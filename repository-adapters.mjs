const commitPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

function safeRepositoryPath(pathname, allowNested, github) {
  const parts = pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').split('/');
  if (parts.length < 2 || (!allowNested && parts.length !== 2) || parts.some((part, index) =>
    part === '.' || part === '..' || !(github && index === 1 ? /^[\w.-]+$/ : /^[\w][\w.-]*$/).test(part))) return null;
  return parts;
}

function encodePath(path) {
  const parts = path.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || part.includes('\0'))) return null;
  return parts.map(encodeURIComponent).join('/');
}

function createAdapter({ id, host, allowNested = false, rawFile, rawRedirectOrigin, tree = '/tree/', blob = '/blob/', lineAnchor = '#L' }) {
  const projectOf = repository => new URL(repository).pathname.slice(1).replace(/\.git$/i, '');
  return Object.freeze({
    id, host,
    rawRedirectOrigin,
    normalize(pathname) {
      const project = safeRepositoryPath(pathname, allowNested, id === 'github');
      return project ? `https://${host}/${project.join('/')}.git` : null;
    },
    rawUrl(repository, commit, path) {
      const encoded = encodePath(path);
      return encoded && commitPattern.test(commit ?? '') ? rawFile(projectOf(repository), commit, encoded, path) : null;
    },
    sourceLink(repository, commit, path, line) {
      if (!commitPattern.test(commit ?? '')) return null;
      const root = `https://${host}/${projectOf(repository)}`;
      if (!path) return `${root}${tree}${commit}`;
      const encoded = encodePath(path);
      return encoded && Number.isSafeInteger(line) && line > 0 ? `${root}${blob}${commit}/${encoded}${lineAnchor}${line}` : null;
    },
  });
}

export const repositoryAdapters = Object.freeze([
  createAdapter({
    id: 'github', host: 'github.com', allowNested: false,
    rawFile: (project, commit, encoded) => `https://raw.githubusercontent.com/${project}/${commit}/${encoded}`,
  }),
  createAdapter({
    id: 'gitlab', host: 'gitlab.com', allowNested: true,
    rawFile: (project, commit, encoded, path) => `https://gitlab.com/api/v4/projects/${encodeURIComponent(project)}/repository/files/${encodeURIComponent(path)}/raw?ref=${commit}`,
    tree: '/-/tree/', blob: '/-/blob/',
  }),
  createAdapter({
    id: 'bitbucket', host: 'bitbucket.org', allowNested: false,
    rawFile: (project, commit, encoded) => `https://api.bitbucket.org/2.0/repositories/${project}/src/${commit}/${encoded}`,
    tree: '/src/', blob: '/src/', lineAnchor: '#lines-',
  }),
  createAdapter({
    id: 'gitee', host: 'gitee.com', allowNested: false,
    rawFile: (project, commit, encoded) => `https://gitee.com/${project}/raw/${commit}/${encoded}`,
    rawRedirectOrigin: 'https://raw.giteeusercontent.com',
  }),
]);

export function normalizeRepositoryUrl(input) {
  if (typeof input !== 'string' || input.length > 2048) return null;
  const match = /^https:\/\/([a-z0-9.-]+)\/([\w.-]+(?:\/[\w.-]+)*)\/?$/i.exec(input.trim());
  if (!match || match[2].split('/').some(part => part === '.' || part === '..')) return null;
  const adapter = repositoryAdapters.find(item => item.host === match[1].toLowerCase());
  if (!adapter) return null;
  const repository = adapter.normalize(match[2]);
  return repository ? { adapter, repository } : null;
}

export function adapterForRepository(repository) {
  return normalizeRepositoryUrl(repository)?.adapter ?? null;
}
