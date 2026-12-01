const get = (id) => document.getElementById(id);
const gallery = get('gallery');
const grid = get('grid');
const empty = get('empty');
const search = get('search');
const folder = get('folder');
const apply = get('apply');
const refresh = get('refresh');
let images = [];
let selected;
let busy = false;
let folderError = '';

function fileName(file) {
  return file.split(/[\\/]/).at(-1);
}

function imageUrl(file) {
  const parts = file.replaceAll('\\', '/').split('/');
  if (parts[0] === '' && parts[1] === '' && parts[2]) {
    return `ztool-file://${parts[2]}/${parts.slice(3).map(encodeURIComponent).join('/')}`;
  }
  return 'ztool-file://' + (parts[0] === '' ? '' : '/') + parts.map(encodeURIComponent).join('/');
}

function setBusy(value) {
  busy = value;
  refresh.disabled = busy;
  apply.disabled = busy || !selected;
}

function feedback(text = '', status = '') {
  get('feedback').textContent = text;
  get('feedback').dataset.status = status;
}

function select(file) {
  if (busy) return;
  selected = file;
  const selection = get('selection');
  selection.textContent = file ? `已选择 ${fileName(file)}` : '请选择一张图片';
  selection.title = file || '';
  apply.disabled = !file;
  feedback();
  for (const tile of grid.children) tile.setAttribute('aria-pressed', String(tile.dataset.file === file));
}

function render() {
  const query = search.value.trim().toLowerCase();
  const visible = images.filter((file) => fileName(file).toLowerCase().includes(query));
  grid.replaceChildren();
  empty.hidden = visible.length > 0;
  empty.textContent = folderError || (images.length ? '没有符合搜索条件的图片。' : '文件夹中没有可用的 JPG、PNG 或 BMP 图片。');
  get('count').textContent = `${visible.length} 张`;
  for (const file of visible) {
    const tile = document.createElement('button');
    tile.type = 'button';
    tile.className = 'cell';
    tile.dataset.file = file;
    tile.title = fileName(file);
    tile.setAttribute('aria-label', fileName(file));
    tile.setAttribute('aria-pressed', String(selected === file));
    const image = document.createElement('img');
    image.src = imageUrl(file);
    image.alt = '';
    image.loading = 'lazy';
    tile.append(image);
    tile.addEventListener('click', () => select(file));
    grid.append(tile);
  }
}

async function load() {
  if (busy) return;
  select(null);
  setBusy(true);
  gallery.setAttribute('aria-busy', 'true');
  search.disabled = true;
  grid.replaceChildren();
  empty.hidden = false;
  empty.textContent = '正在加载图片…';
  get('count').textContent = '';
  images = [];
  folderError = '';
  try {
    const value = folder.value.trim();
    const result = await window.ztoolPlugin.callTool('list_images', value ? { folder: value } : {});
    if (!result.ok) throw new Error(result.text);
    const files = JSON.parse(result.text);
    if (!Array.isArray(files)) throw new Error('插件返回了无效的图片列表。');
    images = files.filter((file) => typeof file === 'string');
  } catch (err) {
    folderError = err.message || '无法读取图片文件夹。';
  } finally {
    setBusy(false);
    search.disabled = false;
    gallery.setAttribute('aria-busy', 'false');
    render();
  }
}

apply.addEventListener('click', async () => {
  if (!selected || busy) return;
  setBusy(true);
  feedback('正在设置…');
  try {
    const result = await window.ztoolPlugin.callTool('set_wallpaper', { imagePath: selected });
    feedback(result.ok ? '壁纸已设置。' : result.text, result.ok ? 'success' : 'error');
  } catch {
    feedback('壁纸设置失败，请重试。', 'error');
  } finally {
    setBusy(false);
  }
});
get('folder-form').addEventListener('submit', (event) => { event.preventDefault(); load(); });
search.addEventListener('input', () => {
  if (selected && !fileName(selected).toLowerCase().includes(search.value.trim().toLowerCase())) select(null);
  render();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !event.isComposing) window.ztoolPlugin.close();
});

load();
