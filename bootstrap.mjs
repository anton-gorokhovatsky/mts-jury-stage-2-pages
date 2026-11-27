const storage = sessionStorage;
const prefix = 'jury-archive-v2:' + location.pathname;
const accessName = prefix + ':access';
const loginName = prefix + ':signed';
const ballotName = prefix + ':scores';
const contact = { id: 'archive-viewer' };
const demoLogin = 'jury01';
const demoPassword = 'archive';
const getBytes = async path => {
  const response = await fetch(path);
  if (!response.ok) throw new Error('Archive resource unavailable');
  return new Uint8Array(await response.arrayBuffer());
};

function readBallots() {
  return JSON.parse(storage.getItem(ballotName) ?? '{"votes":{},"comments":{}}');
}

function createClient(workIds) {
  let authListener;
  const signedIn = () => storage.getItem(loginName) === '1';
  const result = data => ({ data, error: null });
  const failure = (message, status) => ({ data: null, error: { message, status } });
  const auth = {
    async getUser() { return result({ user: signedIn() ? contact : null }); },
    async getSession() { return result({ session: signedIn() ? { user: contact } : null }); },
    onAuthStateChange(listener) { authListener = listener; },
    async signInWithPassword({ email, password }) {
      if (!email.startsWith(demoLogin + '@') || password !== demoPassword) return failure('Invalid login', 400);
      storage.setItem(loginName, '1');
      return result({ user: contact });
    },
    async signOut() {
      storage.removeItem(loginName);
      authListener?.('SIGNED_OUT');
      return result(null);
    }
  };
  return {
    auth,
    from(table) {
      return { select: () => ({ eq(_column, id) {
        const own = signedIn() && id === contact.id;
        if (table === 'jury_members') return { maybeSingle: async () => result(own ? { user_id: contact.id, active: true } : null) };
        return Promise.resolve(result(own ? Object.values(readBallots().votes) : []));
      } }) };
    },
    async rpc(method, payload) {
      const { p_work_id: id, p_answers: answers, p_expected_revision: revision, p_request_id: requestId } = payload;
      if (!signedIn() || !workIds.has(id)) return failure('Unknown work or session', 400);
      const records = readBallots();
      if (method === 'has_jury_comment') return result(Boolean(records.comments[id]));
      if (method === 'submit_jury_comment') {
        const text = payload.p_comment?.trim();
        if (!text || Array.from(text).length > 2000) return failure('Invalid comment', 400);
        records.comments[id] = [...(records.comments[id] ?? []), text];
        storage.setItem(ballotName, JSON.stringify(records));
        return result(true);
      }
      if (method !== 'submit_jury_score' || !Array.isArray(answers) || answers.length !== 2 ||
          !answers.every(n => Number.isInteger(n) && n >= 0 && n <= 5) || typeof requestId !== 'string') {
        return failure('Invalid vote', 400);
      }
      const previous = records.votes[id];
      if (previous?.request_id === requestId && previous.revision === revision + 1 &&
          previous.answers.every((n, i) => n === answers[i])) return result([previous]);
      if ((previous?.revision ?? 0) !== revision) return failure('VOTE_CHANGED', 409);
      const vote = { work_id: id, answers, revision: revision + 1, request_id: requestId };
      records.votes[id] = vote;
      storage.setItem(ballotName, JSON.stringify(records));
      return result([vote]);
    }
  };
}

function mediaLibrary(files, decrypt) {
  const cache = new Map();
  const load = path => {
    const file = files[new URL(path, location.href).pathname.replace(/^.*\/assets\//, '')];
    if (!file) return Promise.reject(new Error('Unknown archive image'));
    if (!cache.has(file)) {
      const promise = decrypt('packed/' + file + '.enc')
        .then(bytes => URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' })))
        .catch(error => { cache.delete(file); throw error; });
      cache.set(file, promise);
    }
    return cache.get(file);
  };

  async function show(img, path) {
    img.dataset.loadingArchive = path;
    img.removeAttribute('src');
    try {
      const url = await load(path);
      if (img.isConnected && img.dataset.loadingArchive === path) img.src = url;
    } catch {
      if (img.isConnected && img.dataset.loadingArchive === path) img.title = 'Лист не загрузился. Откройте его ещё раз.';
    }
  }

  const observer = new IntersectionObserver(entries => {
    entries.filter(entry => entry.isIntersecting).forEach(({target}) => {
      observer.unobserve(target);
      void show(target, target.dataset.archiveSrc);
    });
  }, { rootMargin: '500px' });

  return {
    show,
    bind(app) {
      observer.disconnect();
      app.querySelectorAll('img[data-archive-src]').forEach(img => observer.observe(img));
      const form = app.querySelector('#login-form');
      if (form) {
        form.elements.login.value = demoLogin;
        form.elements.password.value = demoPassword;
      }
    }
  };
}

async function openArchive(raw, enter = false) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(raw)) throw new Error('Invalid invitation');
  const bytes = Uint8Array.from(atob(raw.replaceAll('-', '+').replaceAll('_', '/') + '='), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['decrypt']);
  const decrypt = async path => {
    const packed = await getBytes(path);
    return crypto.subtle.decrypt({ name: 'AES-GCM', iv: packed.slice(0,12) }, key, packed.slice(12));
  };
  const { app, files, workIds } = JSON.parse(new TextDecoder().decode(await decrypt('packed/archive.enc')));
  storage.setItem(accessName, raw);
  if (enter) storage.setItem(loginName, '1');
  window.juryArchive = { ...mediaLibrary(files, decrypt), client: createClient(new Set(workIds)) };
  const source = URL.createObjectURL(new Blob([app], { type: 'text/javascript' }));
  const script = Object.assign(document.createElement('script'), { src: source });
  script.onload = () => URL.revokeObjectURL(source);
  document.body.append(script);
}

const form = document.querySelector('#login-form');
const error = document.querySelector('#login-error');
const fields = form.elements;
const button = form.querySelector('button');
function failed() {
  document.querySelector('#fields')?.classList.add('invalid');
  form.querySelectorAll('input').forEach(input => input.setAttribute('aria-invalid','true'));
  error.textContent = 'Неверный логин или пароль. Попробуйте ещё раз.';
  error.hidden = false;
}

const invite = new URLSearchParams(location.hash.slice(1)).get('access');
if (invite) {
  fields.login.value = demoLogin;
  fields.password.value = invite;
  history.replaceState(null, '', location.pathname + location.search);
}
const knownAccess = storage.getItem(accessName);
if (knownAccess && !invite) {
  openArchive(knownAccess).catch(() => {
    storage.removeItem(accessName);
    storage.removeItem(loginName);
    failed();
  });
}
form.addEventListener('submit', async event => {
  event.preventDefault();
  button.disabled = true;
  button.textContent = 'Входим…';
  error.hidden = true;
  try {
    if (fields.login.value.trim().toLowerCase() !== demoLogin) throw new Error('Invalid login');
    await openArchive(fields.password.value.trim(), true);
  } catch {
    failed();
  } finally {
    button.disabled = false;
    button.textContent = 'Войти';
  }
});
