// ========== 工具函数 ==========
const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);

function toast(msg, err = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "toast" + (err ? " err" : "");
  t.classList.remove("hidden");
  setTimeout(() => t.classList.add("hidden"), 2800);
}

function fmtSize(n) {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / 1024 / 1024).toFixed(1) + " MB";
}

function fmtTime(ts) {
  if (!ts) return "";
  return new Date(ts).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function show(pane) {
  ["#placeholder", "#editorPane", "#sessionPane", "#conversationPane", "#readonlyPane"].forEach((s) =>
    $(s).classList.add("hidden")
  );
  $(pane).classList.remove("hidden");
}

// ========== 状态 ==========
let activeRow = null;
let currentFile = null;
let currentSession = null;
let sessionRows = [];
let sessionRowsPath = "";
let highlightRequestSeq = 0;
let conversationMode = false;
let conversationRequestSeq = 0;
let conversationData = null;
let conversationEventsCollapsed = localStorage.getItem("cxtext.conversation.collapseEvents") === "1";
let cvContextTarget = null;
const treeState = {}; // path -> {open: bool, loaded: bool}

function syncConversationButton() {
  $("#btnConversation").classList.toggle("active", conversationMode);
  $("#btnConversation").textContent = conversationMode ? "▦ 表格视图" : "💬 对话视图";
  $("#btnConversation").title = conversationMode ? "返回会话表格" : "对话时间线视图";
}

// 预览单元格显示的字符数上限；超出部分用带计数的省略号标注（全文仍可被搜索）
const PREVIEW_SHOW = 1000;

// ========== 搜索历史（每个搜索框各存 5 条，localStorage） ==========
function histKey(id) { return "cxtext.hist." + id; }
function loadHist(id) {
  try { return JSON.parse(localStorage.getItem(histKey(id)) || "[]"); } catch { return []; }
}
function pushHist(id, term) {
  term = (term || "").trim();
  if (!term) return;
  let h = loadHist(id).filter((x) => x !== term);
  h.unshift(term);
  h = h.slice(0, 5);
  localStorage.setItem(histKey(id), JSON.stringify(h));
  fillHistDatalist(id);
}
function fillHistDatalist(id) {
  const dl = $("#" + id + "Hist");
  if (!dl) return;
  dl.replaceChildren(...loadHist(id).map((term) => {
    const option = document.createElement("option");
    option.value = term;
    return option;
  }));
}
// 码点安全的字符数组切分（汉字/字母都算 1 个字符）
function cpSlice(s, n) { return Array.from(s).slice(0, n).join(""); }
function cpLen(s) { return Array.from(s).length; }

// 防抖：返回的函数带 .flush()（立即执行挂起的调用，用于 Enter 时确保结果最新）
function debounce(fn, ms) {
  let timer = null, lastArgs = null;
  const wrapped = (...args) => {
    lastArgs = args;
    clearTimeout(timer);
    timer = setTimeout(() => { timer = null; fn(...lastArgs); }, ms);
  };
  wrapped.flush = () => {
    if (timer) { clearTimeout(timer); timer = null; fn(...(lastArgs || [])); }
  };
  return wrapped;
}

// ========== 加载动画 ==========
// 任何可能卡顿的异步操作都包一层：显示全屏遮罩+转圈，结束后隐藏。
let loadingDepth = 0;
function showLoading(msg) {
  loadingDepth++;
  const el = $("#loading");
  if (el) {
    const m = el.querySelector(".loading-msg");
    if (m) m.textContent = msg || "加载中…";
    el.classList.remove("hidden");
  }
}
function hideLoading() {
  loadingDepth = Math.max(0, loadingDepth - 1);
  if (loadingDepth === 0) { const el = $("#loading"); if (el) el.classList.add("hidden"); }
}
// 包裹一个 async 任务，自动显示/隐藏加载动画
async function withLoading(msg, task) {
  showLoading(msg);
  try { return await task(); }
  finally { hideLoading(); }
}

// ========== 文件树 ==========
async function loadRoot() {
  const r = await fetch("/api/root").then((x) => x.json());
  $("#rootPath").textContent = r.root + (r.exists ? "" : "  (不存在!)");
  const tree = $("#tree");
  tree.innerHTML = "";
  tree.appendChild(await buildLevel(""));
}

async function buildLevel(path) {
  const wrap = document.createElement("div");
  const data = await fetch("/api/tree?path=" + encodeURIComponent(path)).then((x) =>
    x.json()
  );
  if (data.error) {
    wrap.textContent = data.error;
    return wrap;
  }
  for (const item of data.items) {
    wrap.appendChild(makeNode(item));
  }
  return wrap;
}

function makeNode(item) {
  const node = document.createElement("div");
  node.className = "node";
  const row = document.createElement("div");
  row.className = "row" + (item.skip ? " skip" : "");
  row.dataset.path = item.path;
  row.dataset.name = item.name.toLowerCase();

  const twist = document.createElement("span");
  twist.className = "twist";
  twist.textContent = item.dir ? "▶" : "";
  const icon = document.createElement("span");
  icon.className = "icon";
  icon.textContent = item.dir ? "📁" : item.session ? "💬" : item.text ? "📄" : "📦";
  const label = document.createElement("span");
  label.className = "label";
  label.textContent = item.name;
  const badge = document.createElement("span");
  badge.className = "badge";
  badge.textContent = item.dir ? "" : fmtSize(item.size);

  row.append(twist, icon, label, badge);
  node.appendChild(row);

  const children = document.createElement("div");
  children.className = "children";
  node.appendChild(children);

  // 恢复展开状态
  if (treeState[item.path] && treeState[item.path].open) {
    twist.textContent = "▼";
    children.dataset.open = "1";
    (async () => {
      children.appendChild(await buildLevel(item.path));
    })();
  }

  row.onclick = async (e) => {
    e.stopPropagation();
    if (item.dir) {
      if (item.skip) {
        toast("该目录较大或为缓存，已跳过展开", true);
        return;
      }
      const open = children.dataset.open === "1";
      if (open) {
        children.innerHTML = "";
        children.dataset.open = "0";
        twist.textContent = "▶";
        treeState[item.path] = { open: false };
      } else {
        children.appendChild(await buildLevel(item.path));
        children.dataset.open = "1";
        twist.textContent = "▼";
        treeState[item.path] = { open: true };
      }
    } else {
      setActive(row);
      openFile(item);
    }
  };

  // 右键菜单
  row.oncontextmenu = (e) => {
    e.preventDefault();
    showContextMenu(e.clientX, e.clientY, item);
  };

  return node;
}

function setActive(row) {
  if (activeRow) activeRow.classList.remove("active");
  activeRow = row;
  row.classList.add("active");
}

// ========== 右键菜单 ==========
let ctxTarget = null;
function showContextMenu(x, y, item) {
  ctxTarget = item;
  const menu = $("#contextMenu");
  menu.classList.remove("hidden");
  menu.style.left = x + "px";
  menu.style.top = y + "px";
}

document.addEventListener("click", () => {
  $("#contextMenu").classList.add("hidden");
});

$$(".ctx-item").forEach((el) => {
  el.onclick = async () => {
    const action = el.dataset.action;
    $("#contextMenu").classList.add("hidden");
    if (!ctxTarget) return;
    if (action === "open") {
      openFile(ctxTarget);
    } else if (action === "rename") {
      const newName = prompt("重命名为：", ctxTarget.name);
      if (!newName || newName === ctxTarget.name) return;
      const r = await fetch("/api/fs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op: "rename", path: ctxTarget.path, newName }),
      }).then((x) => x.json());
      if (r.ok) {
        toast("已重命名");
        loadRoot();
      } else {
        toast(r.error || "重命名失败", true);
      }
    } else if (action === "delete") {
      if (
        !confirm(
          `确定删除 ${ctxTarget.name}？${ctxTarget.dir ? "（文件夹及内容）" : ""}`
        )
      )
        return;
      const r = await fetch("/api/fs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op: "delete", path: ctxTarget.path }),
      }).then((x) => x.json());
      if (r.ok) {
        toast("已删除");
        loadRoot();
      } else {
        toast(r.error || "删除失败", true);
      }
    } else if (action === "newfile") {
      const name = prompt("文件名：");
      if (!name) return;
      const r = await fetch("/api/fs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op: "newfile", path: ctxTarget.path, name }),
      }).then((x) => x.json());
      if (r.ok) {
        toast("已创建");
        loadRoot();
      } else {
        toast(r.error || "创建失败", true);
      }
    } else if (action === "newdir") {
      const name = prompt("文件夹名：");
      if (!name) return;
      const r = await fetch("/api/fs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op: "newdir", path: ctxTarget.path, name }),
      }).then((x) => x.json());
      if (r.ok) {
        toast("已创建");
        loadRoot();
      } else {
        toast(r.error || "创建失败", true);
      }
    }
  };
});


// ========== 文件打开与编辑 ==========
async function openFile(item) {
  if (item.session) return openSession(item);
  highlightRequestSeq++;
  conversationMode = false;
  conversationData = null;
  syncConversationButton();
  currentSession = null;
  currentFile = item;
  const data = await withLoading("打开文件…", () =>
    fetch("/api/file?path=" + encodeURIComponent(item.path)).then((x) => x.json())
  );
  if (!currentFile || currentFile.path !== item.path) return;
  if (data.readonly || data.error) {
    $("#roPath").textContent = item.path;
    $("#roMsg").textContent =
      data.error + (data.size ? ` （${fmtSize(data.size)}）` : "");
    show("#readonlyPane");
    return;
  }
  $("#edPath").textContent = item.path;
  $("#edInfo").textContent = fmtSize(data.size);
  const area = $("#edArea");
  const hl = $("#edHighlight");
  currentFile.mtimeNs = data.mtime_ns;
  area.value = data.content;
  hl.innerHTML = data.html;
  syncScroll();
  area.oninput = onEdit;
  $("#edSave").onclick = () => saveFile(item.path);
  $("#edRename").onclick = () => renameFile(item);
  $("#edDelete").onclick = () => deleteFile(item);
  closeSearch();
  show("#editorPane");
}

function syncScroll() {
  const area = $("#edArea");
  const hl = $("#edHighlight");
  area.onscroll = () => {
    hl.scrollTop = area.scrollTop;
    hl.scrollLeft = area.scrollLeft;
  };
}

// 编辑时：立即以纯文本回填高亮层（保证输入的字符可见），再防抖请求彩色高亮
let hlTimer = null;
function onEdit() {
  const area = $("#edArea");
  const hl = $("#edHighlight");
  const searching = !$("#edSearch").classList.contains("hidden");
  hl.textContent = area.value; // 即时可见（默认色）
  hl.scrollTop = area.scrollTop;
  hl.scrollLeft = area.scrollLeft;
  clearTimeout(hlTimer);
  const requestSeq = ++highlightRequestSeq;
  hlTimer = setTimeout(async () => {
    if (!currentFile) return;
    const filePath = currentFile.path;
    const name = currentFile.name;
    const content = area.value;
    const r = await fetch("/api/highlight", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content, name }),
    }).then((x) => x.json());
    if (requestSeq !== highlightRequestSeq || !currentFile || currentFile.path !== filePath || area.value !== content) return;
    if (r.html !== undefined) {
      // 搜索中：保存新彩色 HTML 供关闭时还原，但当前仍显示命中高亮
      if (!$("#edSearch").classList.contains("hidden")) {
        savedHighlightHtml = r.html;
        runSearch();
      } else {
        hl.innerHTML = r.html;
        hl.scrollTop = area.scrollTop;
        hl.scrollLeft = area.scrollLeft;
      }
    }
  }, 220);
  // 编辑时若正在搜索，立即按新文本重算命中
  if (searching) {
    savedHighlightHtml = null; // 让 paintMatches 以纯文本为底重建
    runSearch();
  }
}

async function saveFile(path) {
  const content = $("#edArea").value;
  const expectedMtimeNs = currentFile && currentFile.path === path ? currentFile.mtimeNs : null;
  const r = await fetch("/api/file", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path, content, expectedMtimeNs }),
  }).then((x) => x.json());
  if (r.ok) {
    const stillOpen = currentFile && currentFile.path === path;
    if (stillOpen) {
      currentFile.mtimeNs = r.mtime_ns;
      $("#edInfo").textContent = fmtSize(r.size);
    }
    toast("已保存" + (r.backup ? "，备份：" + r.backup : ""));
    // 重新高亮
    const item = currentFile;
    if (item && item.path === path) {
      const d2 = await fetch("/api/file?path=" + encodeURIComponent(path)).then((x) =>
        x.json()
      );
      if (d2.html && currentFile && currentFile.path === path) $("#edHighlight").innerHTML = d2.html;
    }
  } else {
    toast(r.error || "保存失败", true);
  }
}

async function renameFile(item) {
  const newName = prompt("重命名为：", item.name);
  if (!newName || newName === item.name) return;
  const r = await fetch("/api/fs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ op: "rename", path: item.path, newName }),
  }).then((x) => x.json());
  if (r.ok) {
    if (currentFile && currentFile.path === item.path) currentFile = null;
    if (currentSession && currentSession.path === item.path) {
      currentSession = null; sessionRows = []; sessionRowsPath = "";
      conversationMode = false; conversationData = null; syncConversationButton();
    }
    toast("已重命名");
    loadRoot();
    show("#placeholder");
  } else {
    toast(r.error || "重命名失败", true);
  }
}

async function deleteFile(item) {
  if (!confirm(`确定删除 ${item.name}？`)) return;
  const r = await fetch("/api/fs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ op: "delete", path: item.path }),
  }).then((x) => x.json());
  if (r.ok) {
    if (currentFile && currentFile.path === item.path) currentFile = null;
    if (currentSession && currentSession.path === item.path) {
      currentSession = null; sessionRows = []; sessionRowsPath = "";
      conversationMode = false; conversationData = null; syncConversationButton();
    }
    toast("已删除");
    loadRoot();
    show("#placeholder");
  } else {
    toast(r.error || "删除失败", true);
  }
}

// ========== 会话表格视图（分页，支持超大文件） ==========
let seOffset = 0;
let sePageSize = 800;
let seTotal = 0;

async function openSession(item) {
  highlightRequestSeq++;
  currentFile = null;
  currentSession = item;
  seOffset = 0;
  sePageSize = parseInt($("#sePageSize").value, 10) || 800;
  $("#seDelete").onclick = () => deleteFile(item);
  if (conversationMode) {
    await loadConversationView();
    return;
  }
  await loadSessionPage();
  show("#sessionPane");
  // 面板可见后再锁定前几列的显式像素宽（隐藏时 offsetWidth 不可靠）
  requestAnimationFrame(initColumnResize);
}

async function loadSessionPage({ silent = false } = {}) {
  const item = currentSession;
  if (!item) return;
  const url =
    "/api/session?path=" + encodeURIComponent(item.path) +
    "&offset=" + seOffset + "&limit=" + sePageSize;
  const request = () => fetch(url).then((x) => x.json());
  const data = silent ? await request() : await withLoading("载入会话…", request);
  if (!currentSession || currentSession.path !== item.path) return;
  if (data.error) {
    toast(data.error, true);
    return;
  }
  $("#sePath").textContent = item.path;
  const m = data.meta || {};
  $("#seMeta").textContent = [m.originator, m.cwd, m.cli_version]
    .filter(Boolean)
    .join(" · ");
  seTotal = data.total || 0;
  seOffset = data.offset || 0;
  sessionRows = data.rows;
  sessionRowsPath = item.path;
  seSelected.clear();          // 切页/重载清空勾选
  filterSession(); // 应用当前页内的类型/角色/关键词过滤
  updatePager();
  updateSeSelCount();
  const wrap = document.querySelector(".session-table-wrap");
  if (wrap) wrap.scrollTop = 0;
}

function updatePager() {
  $("#sePager").classList.remove("hidden"); // 始终显示（含总条数信息）
  const from = seTotal ? seOffset + 1 : 0;
  const to = Math.min(seOffset + sePageSize, seTotal);
  $("#sePageInfo").textContent = `${from}–${to} / 共 ${seTotal} 条`;
  $("#sePrevPage").disabled = seOffset <= 0;
  $("#seNextPage").disabled = seOffset + sePageSize >= seTotal;
}

function conversationImageUrl(sessionPath, image) {
  return `/api/session/image?path=${encodeURIComponent(sessionPath)}&line=${image.line}&index=${image.index}`;
}

function appendConversationImages(parent, item, sessionPath) {
  if (!item.images || !item.images.length || parent.dataset.imagesLoaded === "1") return;
  parent.dataset.imagesLoaded = "1";
  const gallery = document.createElement("div");
  gallery.className = "cv-images";
  item.images.forEach((image, index) => {
    const img = document.createElement("img");
    img.src = conversationImageUrl(sessionPath, image);
    img.alt = `会话图片 ${index + 1}`;
    img.loading = "lazy";
    img.onclick = () => window.open(img.src, "_blank", "noopener");
    img.onerror = () => {
      const error = document.createElement("div");
      error.className = "cv-image-error";
      error.textContent = "图片无法读取或原文件已移动";
      img.replaceWith(error);
    };
    gallery.appendChild(img);
  });
  parent.appendChild(gallery);
}

function decorateConversationImages(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) if (walker.currentNode.nodeValue.includes("[图片]")) nodes.push(walker.currentNode);
  nodes.forEach((node) => {
    const parts = node.nodeValue.split("[图片]");
    const fragment = document.createDocumentFragment();
    parts.forEach((part, index) => {
      if (part) fragment.appendChild(document.createTextNode(part));
      if (index < parts.length - 1) {
        const label = document.createElement("span");
        label.className = "cv-image-label";
        label.textContent = "[图片]";
        fragment.appendChild(label);
      }
    });
    node.replaceWith(fragment);
  });
}

function renderConversationText(element, text) {
  element.textContent = text || "（无文本内容）";
  element.classList.add("cv-raw-text");
  decorateConversationImages(element);
}

async function getConversationItemText(item, sessionPath) {
  if (item._fullText != null) return item._fullText;
  if (item.kind === "user" || item.kind === "assistant") return item.text || "";
  if (item.plen <= (item.shown || "").length) return item.shown || "";
  const response = await fetch(`/api/session/text?path=${encodeURIComponent(sessionPath)}&line=${item.line}`).then((x) => x.json());
  if (response.error) throw new Error(response.error);
  item._fullText = response.text || "";
  return item._fullText;
}

function updateConversationItemText(item, text) {
  item._fullText = text;
  item.text = text;
  item.shown = text.slice(0, 600);
  item.plen = text.length;
  $$(`#conversationTimeline .cv-editable[data-line="${item.line}"]`).forEach((element) => {
    const value = element.dataset.preview === "1" && text.length > 180 ? text.slice(0, 180) + "…" : text;
    renderConversationText(element, value);
  });
}

async function beginConversationEdit(element, item, sessionPath) {
  if (element.querySelector(".cv-inline-editor")) return;
  let original;
  try { original = await getConversationItemText(item, sessionPath); }
  catch (error) { toast(error.message || "内容加载失败", true); return; }
  const editor = document.createElement("textarea");
  editor.className = "cv-inline-editor";
  editor.value = original;
  editor.rows = Math.min(18, Math.max(3, original.split("\n").length + 1));
  element.replaceChildren(editor);
  editor.focus();
  editor.setSelectionRange(editor.value.length, editor.value.length);
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    const text = editor.value;
    if (!save || text === original) { updateConversationItemText(item, original); return; }
    editor.disabled = true;
    try {
      const result = await fetch("/api/session/conversation/edit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: sessionPath, line: item.line, text }),
      }).then((response) => response.json());
      if (!result.ok) throw new Error(result.error || "保存失败");
      updateConversationItemText(item, text);
      toast("已保存，备份：" + result.backup);
    } catch (error) {
      updateConversationItemText(item, original);
      toast(error.message || "保存失败", true);
    }
  };
  editor.onkeydown = (event) => {
    if (event.key === "Escape") { event.preventDefault(); finish(false); }
    else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); finish(true); }
  };
  editor.onblur = () => finish(true);
}

function bindConversationText(element, item, sessionPath, preview = false) {
  element.classList.add("cv-editable");
  element.dataset.line = item.line;
  element.dataset.preview = preview ? "1" : "0";
  element.title = "左键修改，右键查看更多功能";
  element.onclick = (event) => {
    if (event.target.closest("a, img, button, textarea")) return;
    event.preventDefault();
    event.stopPropagation();
    beginConversationEdit(element, item, sessionPath);
  };
  element.oncontextmenu = (event) => {
    event.preventDefault();
    event.stopPropagation();
    cvContextTarget = { element, item, sessionPath };
    const menu = $("#cvContextMenu");
    menu.classList.remove("hidden");
    menu.style.left = Math.min(event.clientX, innerWidth - menu.offsetWidth - 8) + "px";
    menu.style.top = Math.min(event.clientY, innerHeight - menu.offsetHeight - 8) + "px";
  };
}

function createConversationEvent(item, sessionPath) {
  const details = document.createElement("details");
  details.className = "cv-other";
  details.dataset.line = item.line;
  details.dataset.index = item.index;
  const summary = document.createElement("summary");
  const meta = document.createElement("span");
  meta.className = "cv-event-meta";
  meta.textContent = `${item.label || "其他事件"}${item.ts ? " · " + fmtTime(item.ts) : ""} · L${item.line} · ${item.plen || 0} 字符`;
  const snippet = document.createElement("span");
  snippet.className = "cv-event-snippet";
  renderConversationText(snippet, (item.shown || "（无文本内容）").slice(0, 180) + (item.plen > 180 ? "…" : ""));
  bindConversationText(snippet, item, sessionPath, true);
  summary.append(meta, snippet);
  const body = document.createElement("div");
  body.className = "cv-other-body";
  const preview = document.createElement("div");
  preview.className = "cv-other-preview cv-muted";
  preview.textContent = "展开后查看完整详情…";
  body.appendChild(preview);
  details.append(summary, body);
  details.addEventListener("toggle", async () => {
    if (!details.open || details.dataset.loaded === "1") return;
    details.dataset.loaded = "1";
    try {
      const text = await getConversationItemText(item, sessionPath);
      preview.className = "md-body";
      renderConversationText(preview, text);
      bindConversationText(preview, item, sessionPath);
      appendConversationImages(body, item, sessionPath);
    } catch {
      preview.textContent = "内容加载失败";
      preview.classList.add("cv-image-error");
    }
  });
  return details;
}

function createConversationMessage(item, sessionPath) {
  const article = document.createElement("article");
  article.className = `cv-item ${item.kind}`;
  article.dataset.line = item.line;
  article.dataset.index = item.index;
  const card = document.createElement("div");
  card.className = "cv-card";
  const head = document.createElement("div");
  head.className = "cv-head";
  const role = document.createElement("span");
  role.className = "cv-role";
  role.textContent = item.label;
  head.appendChild(role);
  if (item.ts) {
    const time = document.createElement("span");
    time.textContent = fmtTime(item.ts);
    head.appendChild(time);
  }
  if (item.kind === "assistant" && (item.thinking_ms != null || item.duration_ms != null)) {
    const thinking = document.createElement("span");
    thinking.className = "cv-thinking";
    const first = item.thinking_ms != null ? `思考 ${fmtDuration(item.thinking_ms)}` : "";
    const total = item.duration_ms != null ? `总耗时 ${fmtDuration(item.duration_ms)}` : "";
    thinking.textContent = [first, total].filter(Boolean).join(" · ");
    head.appendChild(thinking);
  }
  const line = document.createElement("span");
  line.className = "cv-line";
  line.textContent = `L${item.line}`;
  head.appendChild(line);
  const body = document.createElement("div");
  body.className = "md-body";
  renderConversationText(body, item.text || "");
  bindConversationText(body, item, sessionPath);
  card.append(head, body);
  appendConversationImages(card, item, sessionPath);
  article.appendChild(card);
  return article;
}

function appendConversationEventGroup(parent, items, sessionPath) {
  if (!items.length) return;
  if (!conversationEventsCollapsed) {
    items.forEach((item) => parent.appendChild(createConversationEvent(item, sessionPath)));
    return;
  }
  const group = document.createElement("details");
  group.className = "cv-event-group";
  const summary = document.createElement("summary");
  const first = items[0];
  const last = items[items.length - 1];
  group.dataset.line = first.line;
  group.dataset.index = first.index;
  group.dataset.endIndex = last.index;
  summary.textContent = `${items.length} 个中间事件 · L${first.line}–L${last.line}`;
  const body = document.createElement("div");
  body.className = "cv-event-group-body";
  items.forEach((item) => body.appendChild(createConversationEvent(item, sessionPath)));
  group.append(summary, body);
  parent.appendChild(group);
}

function numericDataset(element, key) {
  const value = Number(element && element.dataset ? element.dataset[key] : NaN);
  return Number.isFinite(value) ? value : null;
}

function captureConversationAnchor() {
  const timeline = $("#conversationTimeline");
  if (!timeline || timeline.classList.contains("hidden")) return null;
  const bounds = timeline.getBoundingClientRect();
  const visible = (element) => {
    const rect = element.getBoundingClientRect();
    return rect.height > 0 && rect.bottom > bounds.top && rect.top < bounds.bottom;
  };
  const leaves = Array.from(timeline.querySelectorAll(".cv-item, .cv-other")).filter(visible);
  const groups = Array.from(timeline.children).filter((element) => element.matches(".cv-event-group") && visible(element));
  const pool = leaves.length ? leaves : groups;
  const element = pool.reduce((best, candidate) => {
    if (!best) return candidate;
    const candidateDistance = Math.abs(candidate.getBoundingClientRect().top - bounds.top);
    const bestDistance = Math.abs(best.getBoundingClientRect().top - bounds.top);
    return candidateDistance < bestDistance ? candidate : best;
  }, null);
  if (!element) return null;
  return {
    line: numericDataset(element, "line"),
    index: numericDataset(element, "index"),
    offset: element.getBoundingClientRect().top - bounds.top,
  };
}

function restoreConversationAnchor(anchor) {
  if (!anchor) return;
  const timeline = $("#conversationTimeline");
  const candidates = Array.from(timeline.children).filter((element) =>
    element.matches(".cv-item, .cv-other, .cv-event-group")
  );
  let target = candidates.find((element) => numericDataset(element, "line") === anchor.line);
  if (!target && anchor.index != null) {
    target = candidates.find((element) => {
      const start = numericDataset(element, "index");
      const end = numericDataset(element, "endIndex");
      return start != null && end != null && start <= anchor.index && anchor.index <= end;
    });
  }
  if (!target && anchor.index != null) {
    target = candidates.reduce((best, element) => {
      const index = numericDataset(element, "index");
      if (index == null) return best;
      if (!best || Math.abs(index - anchor.index) < Math.abs(numericDataset(best, "index") - anchor.index)) return element;
      return best;
    }, null);
  }
  if (!target) return;
  const bounds = timeline.getBoundingClientRect();
  timeline.scrollTop += target.getBoundingClientRect().top - bounds.top - (anchor.offset || 0);
}

function captureTableAnchor() {
  const wrap = $(".session-table-wrap");
  if (!wrap) return null;
  const bounds = wrap.getBoundingClientRect();
  const element = Array.from($$("#seTable tbody tr")).find((row) => row.getBoundingClientRect().bottom > bounds.top);
  if (!element || !element._row) return null;
  return {
    line: element._row.line,
    index: element._row.index != null ? element._row.index : seOffset,
    offset: element.getBoundingClientRect().top - bounds.top,
  };
}

function restoreTableAnchor(anchor) {
  if (!anchor) return;
  const wrap = $(".session-table-wrap");
  const rows = Array.from($$("#seTable tbody tr"));
  let target = rows.find((row) => row._row && row._row.line === anchor.line);
  if (!target && anchor.index != null) {
    target = rows.reduce((best, row) => {
      if (!row._row || row._row.index == null) return best;
      if (!best || Math.abs(row._row.index - anchor.index) < Math.abs(best._row.index - anchor.index)) return row;
      return best;
    }, null);
  }
  if (!wrap || !target) return;
  const bounds = wrap.getBoundingClientRect();
  wrap.scrollTop += target.getBoundingClientRect().top - bounds.top - (anchor.offset || 0);
}

function renderConversationTimeline(data, sessionPath, anchor = null) {
  const timeline = $("#conversationTimeline");
  const fragment = document.createDocumentFragment();
  let events = [];
  timeline.innerHTML = "";
  for (const item of data.items || []) {
    if (item.kind === "user" || item.kind === "assistant") {
      appendConversationEventGroup(fragment, events, sessionPath);
      events = [];
      fragment.appendChild(createConversationMessage(item, sessionPath));
    } else {
      events.push(item);
    }
  }
  appendConversationEventGroup(fragment, events, sessionPath);
  timeline.appendChild(fragment);
  restoreConversationAnchor(anchor);
  $("#cvCollapseEvents").classList.toggle("active", conversationEventsCollapsed);
  $("#cvCollapseEvents").textContent = conversationEventsCollapsed ? "展开事件" : "收起事件";
}

async function loadConversationView(anchor = null) {
  const item = currentSession;
  if (!item) return;
  if (!anchor && conversationData && conversationData.path === item.path) anchor = captureConversationAnchor();
  const requestSeq = ++conversationRequestSeq;
  const data = await withLoading("生成对话时间线…", () =>
    fetch("/api/session/conversation?path=" + encodeURIComponent(item.path)).then((x) => x.json())
  );
  if (requestSeq !== conversationRequestSeq || !currentSession || currentSession.path !== item.path) return;
  if (data.error) { toast(data.error, true); return; }
  conversationData = data;
  $("#cvPath").textContent = item.path;
  $("#cvMeta").textContent = `${data.dialogue_count || 0} 条对话 · ${data.other_count || 0} 条折叠事件`;
  renderConversationTimeline(data, item.path);
  show("#conversationPane");
  requestAnimationFrame(() => restoreConversationAnchor(anchor));
}

async function setConversationMode(enabled) {
  if (enabled && !currentSession) {
    toast("请先从左侧打开一个会话文件", true);
    return;
  }
  conversationMode = enabled;
  syncConversationButton();
  if (enabled) {
    const anchor = captureTableAnchor();
    await loadConversationView(anchor);
  } else if (currentSession) {
    const anchor = captureConversationAnchor();
    const targetOffset = anchor && anchor.index != null
      ? Math.floor(anchor.index / sePageSize) * sePageSize : seOffset;
    if (sessionRowsPath !== currentSession.path || targetOffset !== seOffset) {
      seOffset = targetOffset;
      await loadSessionPage({ silent: true });
    }
    show("#sessionPane");
    requestAnimationFrame(() => restoreTableAnchor(anchor));
  }
}

$("#btnConversation").onclick = () => setConversationMode(!conversationMode);
$("#cvCollapseEvents").onclick = () => {
  const anchor = captureConversationAnchor();
  conversationEventsCollapsed = !conversationEventsCollapsed;
  localStorage.setItem("cxtext.conversation.collapseEvents", conversationEventsCollapsed ? "1" : "0");
  if (conversationData && currentSession) renderConversationTimeline(conversationData, currentSession.path, anchor);
};

$("#sePrevPage").onclick = () => {
  if (seOffset <= 0) return;
  seOffset = Math.max(0, seOffset - sePageSize);
  loadSessionPage();
};
$("#seNextPage").onclick = () => {
  if (seOffset + sePageSize >= seTotal) return;
  seOffset += sePageSize;
  loadSessionPage();
};
$("#sePageSize").onchange = () => {
  sePageSize = parseInt($("#sePageSize").value, 10) || 800;
  seOffset = 0;
  loadSessionPage();
};

// 只渲染 5 列（行号/时间戳/识别类型/角色/预览）。预览只显示前段(row.shown)，
// 余量用带计数的省略号标注；搜索由服务端在完整原文里做，覆盖任意大小的省略内容。
// 左键单击预览 → 编辑原始 JSON；时间戳/类型/角色单元格 → 就地编辑；右键预览 → 更多操作。
// filtered=true 时（应用了类型/角色筛选）在行号后显示筛选后的序号 #n。
function renderSessionTable(rows, filtered) {
  const tbody = $("#seTable tbody");
  tbody.innerHTML = "";
  rows.forEach((row, i) => {
    const tr = document.createElement("tr");
    tr._row = row;
    tr.dataset.line = row.line;
    tr.dataset.index = row.index;
    const ord = filtered ? `<span class="filt-ord">#${i + 1}</span>` : "";
    const checked = seSelected.has(row.line) ? " checked" : "";
    const rtypeClass = cssToken(row.rtype);
    const roleClass = cssToken(row.role);
    tr.innerHTML = `
      <td class="col-check"><input type="checkbox" class="row-check"${checked}></td>
      <td><span class="lineno">${row.line}</span>${ord}</td>
      <td class="editable" data-field="timestamp" title="单击修改时间戳">${escapeHtml(fmtTime(row.ts))}</td>
      <td class="editable" data-field="type" title="单击修改识别类型"><span class="rtype ${rtypeClass}">${escapeHtml(row.rtype)}</span></td>
      <td class="editable" data-field="role" title="单击修改角色"><span class="role-${roleClass}">${escapeHtml(row.role || "-")}</span></td>
      <td class="preview" title="单击编辑原始 JSON，右键更多操作"></td>
    `;
    // 勾选：加入/移出备份选择集（阻止冒泡，避免误触单元格编辑）
    const chk = tr.querySelector(".row-check");
    chk.addEventListener("click", (e) => e.stopPropagation());
    chk.addEventListener("change", () => {
      if (chk.checked) seSelected.add(row.line);
      else seSelected.delete(row.line);
      updateSeSelCount();
      syncCheckAll();
    });
    const pv = tr.querySelector(".preview");
    pv._shown = row.shown || "";           // 服务端返回的显示前段
    pv._plen = row.plen != null ? row.plen : cpLen(pv._shown); // 全文真实长度
    pv._shownLen = cpLen(pv._shown);
    renderPreviewPlain(pv);
    pv.addEventListener("click", () => openRawEditor(row));
    pv.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      openSeContextMenu(e.clientX, e.clientY, pv, row);
    });
    // 就地编辑：时间戳/类型/角色
    tr.querySelectorAll("td.editable").forEach((td) => {
      td.addEventListener("click", () => startCellEdit(td, row));
    });
    tbody.appendChild(tr);
  });
  // 新一批单元格渲染后，若有查找词则重新着色（服务端计数另行触发）
  if ($("#seSearchInput").value && $("#seSearchOn").checked) runSeSearch();
  syncCheckAll();
}

// ---------- 备份选择：勾选若干行，单独备份成一个 .bak ----------
const seSelected = new Set(); // 选中的行号集合（跨筛选保留）
function updateSeSelCount() {
  const n = seSelected.size;
  $("#seSelCount").textContent = n ? `已选 ${n} 行` : "";
  $("#seBackupSel").disabled = n === 0;
}
// 让表头“全选”框反映当前页的勾选状态
function syncCheckAll() {
  const boxes = Array.from($$("#seTable tbody .row-check"));
  const all = $("#seCheckAll");
  if (!all) return;
  const checkedCount = boxes.filter((b) => b.checked).length;
  all.checked = boxes.length > 0 && checkedCount === boxes.length;
  all.indeterminate = checkedCount > 0 && checkedCount < boxes.length;
}
// 表头全选/取消（只作用于当前可见行）
function bindCheckAll() {
  const all = $("#seCheckAll");
  if (!all) return;
  all.onchange = () => {
    Array.from($$("#seTable tbody tr")).forEach((tr) => {
      const chk = tr.querySelector(".row-check");
      if (!chk || !tr._row) return;
      chk.checked = all.checked;
      if (all.checked) seSelected.add(tr._row.line);
      else seSelected.delete(tr._row.line);
    });
    updateSeSelCount();
  };
}
bindCheckAll();
// 备份所选：把勾选的行导出为一个带时间戳的 .bak
async function backupSelected() {
  if (!currentSession || seSelected.size === 0) return;
  const lines = Array.from(seSelected).sort((a, b) => a - b);
  const r = await withLoading("备份所选…", () =>
    fetch("/api/session/backup", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: currentSession.path, lines }),
    }).then((x) => x.json())
  );
  if (r.ok) toast(`已备份 ${r.count} 行：${r.backup}`);
  else toast(r.error || "备份失败", true);
}
$("#seBackupSel").onclick = backupSelected;

// 计算被省略的字符数（真实长度 - 已显示长度）
function omittedCount(pv) { return Math.max(0, pv._plen - pv._shownLen); }

// 无搜索时的纯文本渲染：显示前段 + 省略计数标记
function renderPreviewPlain(pv) {
  let html = escapeHtml(pv._shown);
  const omit = omittedCount(pv);
  if (omit > 0) html += omitBadgeHtml(omit);
  pv.innerHTML = html;
}
function omitBadgeHtml(n, cur) {
  return `<span class="omit-badge${cur ? " cur" : ""}" title="此处省略 ${n} 个字符（搜索仍会检索这部分）">⟨…省略 ${n} 字符⟩</span>`;
}

function escapeHtml(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
function cssToken(s) { return String(s == null ? "" : s).replace(/[^a-zA-Z0-9_-]/g, "_"); }

function renderInlineMarkdown(raw) {
  const codeTokens = [];
  let source = String(raw == null ? "" : raw).replace(/`([^`\n]+)`/g, (_match, code) => {
    const token = `\uE000${codeTokens.length}\uE001`;
    codeTokens.push(`<code>${escapeHtml(code)}</code>`);
    return token;
  });
  let html = escapeHtml(source);
  html = html.replace(/!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g,
    '<img class="md-inline-image" src="$2" alt="$1" loading="lazy">');
  html = html.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/~~([^~]+)~~/g, "<del>$1</del>");
  html = html.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  html = html.replace(/\uE000(\d+)\uE001/g, (_match, index) => codeTokens[Number(index)] || "");
  return html;
}

function splitMarkdownRow(line) {
  return line.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());
}

function renderMarkdown(text) {
  const lines = String(text == null ? "" : text).replace(/\r\n?/g, "\n").split("\n");
  const html = [];
  let paragraph = [];
  let listTag = null;
  let inCode = false;
  let codeLanguage = "";
  let codeLines = [];
  const closeList = () => { if (listTag) { html.push(`</${listTag}>`); listTag = null; } };
  const flushParagraph = () => {
    if (!paragraph.length) return;
    html.push(`<p>${paragraph.map(renderInlineMarkdown).join("<br>")}</p>`);
    paragraph = [];
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const fence = line.match(/^```\s*([\w+-]*)\s*$/);
    if (fence) {
      if (inCode) {
        html.push(`<pre><code class="language-${cssToken(codeLanguage)}">${escapeHtml(codeLines.join("\n"))}</code></pre>`);
        inCode = false; codeLines = []; codeLanguage = "";
      } else {
        flushParagraph(); closeList(); inCode = true; codeLanguage = fence[1] || "";
      }
      continue;
    }
    if (inCode) { codeLines.push(line); continue; }
    if (!line.trim()) { flushParagraph(); closeList(); continue; }

    if (index + 1 < lines.length && line.includes("|") && /^\s*\|?\s*:?-{3,}/.test(lines[index + 1])) {
      flushParagraph(); closeList();
      const headers = splitMarkdownRow(line);
      html.push("<table><thead><tr>" + headers.map((cell) => `<th>${renderInlineMarkdown(cell)}</th>`).join("") + "</tr></thead><tbody>");
      index += 2;
      while (index < lines.length && lines[index].includes("|") && lines[index].trim()) {
        html.push("<tr>" + splitMarkdownRow(lines[index]).map((cell) => `<td>${renderInlineMarkdown(cell)}</td>`).join("") + "</tr>");
        index++;
      }
      html.push("</tbody></table>");
      index--;
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      flushParagraph(); closeList();
      const level = heading[1].length;
      html.push(`<h${level}>${renderInlineMarkdown(heading[2])}</h${level}>`);
      continue;
    }
    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      flushParagraph(); closeList(); html.push("<hr>"); continue;
    }
    const quote = line.match(/^>\s?(.*)$/);
    if (quote) {
      flushParagraph(); closeList(); html.push(`<blockquote>${renderInlineMarkdown(quote[1])}</blockquote>`); continue;
    }
    const unordered = line.match(/^\s*[-+*]\s+(.+)$/);
    const ordered = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (unordered || ordered) {
      flushParagraph();
      const wanted = unordered ? "ul" : "ol";
      if (listTag !== wanted) { closeList(); listTag = wanted; html.push(`<${wanted}>`); }
      html.push(`<li>${renderInlineMarkdown((unordered || ordered)[1])}</li>`);
      continue;
    }
    closeList();
    paragraph.push(line);
  }
  if (inCode) html.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
  flushParagraph(); closeList();
  return html.join("");
}

function fmtDuration(ms) {
  if (!Number.isFinite(Number(ms))) return "";
  const value = Number(ms);
  if (value < 1000) return `${Math.round(value)}ms`;
  if (value < 60000) return `${(value / 1000).toFixed(value < 10000 ? 1 : 0)}s`;
  return `${Math.floor(value / 60000)}m ${Math.round((value % 60000) / 1000)}s`;
}

// ---------- 就地更新单行（不整页重载，保留滚动位置与筛选/搜索状态） ----------
// 服务端修改后返回新的 row 对象；这里只重建那一个 <tr>，避免大会话编辑后卡顿、跳位。
function patchRow(newRow) {
  if (!newRow) { loadSessionPage(); return; }
  // 同步内存中的 sessionRows（供筛选/搜索使用）
  const si = sessionRows.findIndex((r) => r.line === newRow.line);
  if (si >= 0 && newRow.index == null) newRow.index = sessionRows[si].index;
  if (si >= 0) sessionRows[si] = newRow;
  // 找到对应的可见 <tr> 并原地重建；找不到（被筛掉）就忽略
  const tr = Array.from($$("#seTable tbody tr")).find((t) => t._row && t._row.line === newRow.line);
  if (!tr) return;
  const wrap = document.querySelector(".session-table-wrap");
  const keepScroll = wrap ? wrap.scrollTop : 0;
  tr._row = newRow;
  // 更新可编辑单元格
  const tsTd = tr.querySelector('td[data-field="timestamp"]');
  const tyTd = tr.querySelector('td[data-field="type"]');
  const roTd = tr.querySelector('td[data-field="role"]');
  if (tsTd) tsTd.textContent = fmtTime(newRow.ts);
  if (tyTd) tyTd.innerHTML = `<span class="rtype ${cssToken(newRow.rtype)}">${escapeHtml(newRow.rtype)}</span>`;
  if (roTd) roTd.innerHTML = `<span class="role-${cssToken(newRow.role)}">${escapeHtml(newRow.role || "-")}</span>`;
  // 更新预览
  const pv = tr.querySelector(".preview");
  if (pv) {
    pv._shown = newRow.shown || "";
    pv._plen = newRow.plen != null ? newRow.plen : cpLen(pv._shown);
    pv._shownLen = cpLen(pv._shown);
    renderPreviewPlain(pv);
  }
  if (wrap) wrap.scrollTop = keepScroll;
  // 若正在搜索，重新着色本页（保持高亮一致）
  if ($("#seSearchInput").value && $("#seSearchOn").checked) runSeSearch();
}

// ---------- 单元格就地编辑（时间戳/识别类型/角色） ----------
let editingCellEl = null;
function startCellEdit(td, row) {
  if (td.querySelector(".cell-edit")) return; // 已在编辑
  if (editingCellEl) return;                  // 一次只编辑一个
  const field = td.dataset.field;
  const cur = field === "timestamp" ? (row.ts || "")
            : field === "type" ? (row.rtype || "")
            : (row.role || "");
  const orig = td.innerHTML;
  editingCellEl = td;
  td.innerHTML = "";
  const inp = document.createElement("input");
  inp.className = "cell-edit";
  inp.value = cur;
  td.appendChild(inp);
  inp.focus();
  inp.select();
  let done = false;
  const restore = () => { td.innerHTML = orig; editingCellEl = null; };
  const commit = async () => {
    if (done) return; done = true;
    const value = inp.value;
    if (value === cur) { restore(); return; }
    const r = await withLoading("保存修改…", () => fetch("/api/session/field", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: currentSession.path, line: row.line, field, value }),
    }).then((x) => x.json()));
    if (r.ok) { editingCellEl = null; toast("已修改，备份：" + r.backup); patchRow(r.row); }
    else { toast(r.error || "修改失败", true); restore(); }
  };
  inp.onkeydown = (e) => {
    if (e.key === "Enter") { e.preventDefault(); commit(); }
    else if (e.key === "Escape") { e.preventDefault(); done = true; restore(); }
  };
  inp.onblur = () => { if (!done) commit(); };
}

// ---------- 类型/角色 多选筛选 ----------
function refreshMsToggle(toggleSel, panelSel, allLabel) {
  const sel = Array.from($$(panelSel + " input[type=checkbox]:checked")).map((c) => c.value);
  const t = $(toggleSel);
  t.classList.toggle("has-sel", sel.length > 0);
  t.textContent = (sel.length ? `${allLabel.replace("全部", "")}(${sel.length})` : allLabel) + " ▾";
}
function filterSession() {
  const types = Array.from($$("#seTypePanel input:checked")).map((c) => c.value);
  const roles = Array.from($$("#seRolePanel input:checked")).map((c) => c.value);
  const isFiltered = types.length > 0 || roles.length > 0;
  const filtered = sessionRows.filter((row) => {
    if (types.length && !types.includes(row.rtype)) return false;
    if (roles.length && !roles.includes(row.role)) return false;
    return true;
  });
  renderSessionTable(filtered, isFiltered);
}

// ---------- 原始 JSON 编辑器（仅原始 JSON；完整内容按需读取，避免分页响应过大） ----------
let leLine = -1;
function openRawEditor(row) {
  leLine = row.line;
  const sessionPath = currentSession.path;
  $("#leLineNo").textContent = row.line;
  const area = $("#leRawArea");
  const saveButton = $("#leSaveRaw");
  let loaded = false;
  $("#leFmt").checked = false; // 默认原始单行
  area.value = "正在载入…";
  area.disabled = true;
  saveButton.disabled = true;
  leRenderRaw();
  area.oninput = leRenderRaw; // 编辑正文时重刷高亮（含搜索命中）
  area.onscroll = leSyncScroll;
  $("#leSaveRaw").onclick = () => saveRaw(row.line);
  $("#lineEditor").classList.remove("hidden");
  fetch(`/api/session/line?path=${encodeURIComponent(sessionPath)}&line=${row.line}`)
    .then((x) => x.json())
    .then((data) => {
      if (leLine !== row.line || !currentSession || currentSession.path !== sessionPath) return;
      if (data.error || data.raw == null) {
        area.value = "";
        toast(data.error || "读取原始 JSON 失败", true);
        return;
      }
      area.value = data.raw;
      loaded = true;
      leRenderRaw();
    })
    .catch(() => {
      if (leLine === row.line) toast("读取原始 JSON 失败", true);
    })
    .finally(() => {
      if (leLine === row.line && currentSession && currentSession.path === sessionPath) {
        area.disabled = !loaded;
        saveButton.disabled = !loaded;
      }
    });
}
// 也允许旧入口（右键“编辑原始 JSON”）按行号打开
window.editLine = (lineno) => {
  const tr = Array.from($$("#seTable tbody tr")).find((t) => t._row && t._row.line === lineno);
  openRawEditor(tr ? tr._row : { line: lineno, raw: null });
};

function leRawSyncHighlight() { leRenderRaw(); } // 兼容旧调用
function leSyncScroll() {
  const area = $("#leRawArea"), hl = $("#leRawHighlight");
  hl.scrollTop = area.scrollTop; hl.scrollLeft = area.scrollLeft;
}

async function saveRaw(lineno) {
  let raw = $("#leRawArea").value;
  // 若开了格式化（多行缩进），保存前压缩回单行 JSONL；压缩失败则原样保存
  if ($("#leFmt").checked) {
    try { raw = JSON.stringify(JSON.parse(raw)); } catch { /* 保持原样 */ }
  }
  const r = await withLoading("保存中…", () =>
    fetch("/api/session/raw", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: currentSession.path, line: lineno, raw }),
    }).then((x) => x.json())
  );
  if (r.ok) {
    toast("已保存，备份：" + r.backup);
    if (conversationMode) {
      await loadConversationView();
    } else {
      // 只就地更新这一行（保留滚动位置），不整页重载 → 大会话不卡
      if (r.row) patchRow(r.row); else loadSessionPage();
    }
    $("#lineEditor").classList.add("hidden");
  } else {
    toast(r.error || "保存失败", true);
  }
}

window.deleteLine = async (lineno) => {
  if (!confirm(`确定删除第 ${lineno} 行？（会先自动备份）`)) return;
  const r = await withLoading("删除中…", () =>
    fetch("/api/session/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: currentSession.path, line: lineno }),
    }).then((x) => x.json())
  );
  if (r.ok) {
    toast("已删除，备份：" + r.backup);
    // 删除改变行数，仍需重载本页，但保留滚动位置
    const wrap = document.querySelector(".session-table-wrap");
    const keep = wrap ? wrap.scrollTop : 0;
    loadSessionPage().then(() => { if (wrap) wrap.scrollTop = keep; });
  } else {
    toast(r.error || "删除失败", true);
  }
};

$("#closeLineEditor").onclick = () => {
  leLine = -1;
  closeLeSearch();
  $("#lineEditor").classList.add("hidden");
};

// ---------- 原始 JSON 编辑器内查找（与预览搜索同款：mark 高亮 + 上/下一个 + 计数） ----------
// 搜索框常驻。oninput 只“着色+计数”，不 focus/不选中/不滚动（否则中文组词或英文
// 首字符会把光标夺回文本、打断输入）；只有 Enter / 上一个 / 下一个才 reveal。
let leMatches = [];
let leIdx = -1;
let leComposing = false; // 输入法组词中
function leSearchActive() {
  return $("#leSearchOn").checked && $("#leSearchInput").value.length > 0;
}
function openLeSearch() {
  fillHistDatalist("leSearch");
  const inp = $("#leSearchInput");
  inp.focus(); inp.select();
}
function closeLeSearch() {
  // 常驻框：等价“清空”
  $("#leSearchInput").value = "";
  leMatches = []; leIdx = -1;
  leRenderRaw();
}
// 统一渲染高亮层：搜索激活→打 mark，否则纯文本。只着色+计数，不 reveal。
function leRenderRaw() {
  const area = $("#leRawArea");
  const hl = $("#leRawHighlight");
  const text = area.value;
  leMatches = [];
  if (!leSearchActive()) {
    hl.textContent = text; // 无搜索：纯文本
    leIdx = -1;
    leSyncScroll();
    updateLeCount();
    return;
  }
  const q = $("#leSearchInput").value;
  const lc = text.toLowerCase(), lq = q.toLowerCase();
  let from = 0, at;
  while ((at = lc.indexOf(lq, from)) !== -1) { leMatches.push(at); from = at + lq.length; }
  if (leIdx >= leMatches.length) leIdx = leMatches.length ? 0 : -1;
  if (leIdx < 0 && leMatches.length) leIdx = 0;
  let html = "", cursor = 0;
  leMatches.forEach((pos, i) => {
    html += escapeHtml(text.slice(cursor, pos));
    const cls = i === leIdx ? ' class="cur"' : "";
    html += `<mark${cls}>` + escapeHtml(text.slice(pos, pos + q.length)) + "</mark>";
    cursor = pos + q.length;
  });
  html += escapeHtml(text.slice(cursor));
  hl.innerHTML = html;
  leSyncScroll();
  updateLeCount(); // 只着色计数，不 reveal
}
function runLeSearch() { leRenderRaw(); }
// reveal=true 才滚动定位。用命中 <mark> 的真实像素位置滚动（单行紧凑 JSON 也能滚到）。
function paintLeCurrent(reveal) {
  const marks = $$("#leRawHighlight mark");
  marks.forEach((m, i) => m.classList.toggle("cur", i === leIdx));
  if (reveal && leIdx >= 0 && marks[leIdx]) {
    const area = $("#leRawArea");
    const cur = marks[leIdx];
    area.scrollTop = Math.max(0, cur.offsetTop - area.clientHeight / 2);
    area.scrollLeft = Math.max(0, cur.offsetLeft - area.clientWidth / 2);
    leSyncScroll();
  }
  updateLeCount();
}
function updateLeCount() {
  $("#leSearchCount").textContent = (leMatches.length ? leIdx + 1 : 0) + "/" + leMatches.length;
}
function nextLeMatch(dir) {
  if (!leMatches.length) return;
  leIdx = (leIdx + dir + leMatches.length) % leMatches.length;
  paintLeCurrent(true); // 显式导航才滚动
}
const runLeSearchDebounced = debounce(runLeSearch, 180);
$("#leSearchInput").addEventListener("compositionstart", () => { leComposing = true; });
$("#leSearchInput").addEventListener("compositionend", () => { leComposing = false; runLeSearchDebounced(); });
$("#leSearchInput").addEventListener("input", () => { if (!leComposing) runLeSearchDebounced(); });
$("#leSearchInput").onkeydown = (e) => {
  if (e.key === "Enter") { if (leComposing) return; e.preventDefault(); runLeSearchDebounced.flush(); pushHist("leSearch", e.target.value); nextLeMatch(e.shiftKey ? -1 : 1); }
  else if (e.key === "Escape") { closeLeSearch(); $("#leRawArea").focus(); }
};
$("#leSearchOn").onchange = () => {
  $("#leSearchInput").disabled = !$("#leSearchOn").checked;
  runLeSearch();
};
$("#leSearchNext").onclick = () => nextLeMatch(1);
$("#leSearchPrev").onclick = () => nextLeMatch(-1);
$("#leSearchClose").onclick = () => { closeLeSearch(); $("#leRawArea").focus(); };
// JSON 格式化开关：勾选→带缩进美化；取消→压缩单行。保存时始终压缩回单行 JSONL。
$("#leFmt").onchange = () => {
  const area = $("#leRawArea");
  let obj;
  try { obj = JSON.parse(area.value); }
  catch { toast("当前内容不是合法 JSON，无法格式化", true); $("#leFmt").checked = false; return; }
  area.value = $("#leFmt").checked ? JSON.stringify(obj, null, 2) : JSON.stringify(obj);
  leRenderRaw();
};

// ========== 快捷入口 ==========
$("#btnShortcuts").onclick = async () => {
  const d = await fetch("/api/shortcuts").then((x) => x.json());
  const body = $("#shortcutsBody");
  body.innerHTML = "";
  // 会话
  if (d.sessions && d.sessions.length > 0) {
    const sec = document.createElement("div");
    sec.className = "shortcut-sec";
    sec.innerHTML = "<h3>会话（按日期）</h3>";
    const list = document.createElement("div");
    list.className = "shortcut-list";
    for (const year of d.sessions) {
      for (const month of year.months) {
        for (const day of month.days) {
          const btn = document.createElement("div");
          btn.className = "shortcut-item";
          btn.innerHTML = `<span class="shortcut-day">${escapeHtml(year.name)}-${escapeHtml(month.name)}-${escapeHtml(day.name)}</span> ${escapeHtml(day.count)} 条`;
          btn.onclick = () => {
            jumpTo(day.path);
            $("#shortcutsPanel").classList.add("hidden");
          };
          list.appendChild(btn);
        }
      }
    }
    sec.appendChild(list);
    body.appendChild(sec);
  }
  // 文件夹
  if (d.folders && d.folders.length > 0) {
    const sec = document.createElement("div");
    sec.className = "shortcut-sec";
    sec.innerHTML = "<h3>常用文件夹</h3>";
    const list = document.createElement("div");
    list.className = "shortcut-list";
    for (const f of d.folders) {
      const btn = document.createElement("div");
      btn.className = "shortcut-item";
      btn.textContent = f.name;
      btn.onclick = () => {
        jumpTo(f.path);
        $("#shortcutsPanel").classList.add("hidden");
      };
      list.appendChild(btn);
    }
    sec.appendChild(list);
    body.appendChild(sec);
  }
  // 文件
  if (d.files && d.files.length > 0) {
    const sec = document.createElement("div");
    sec.className = "shortcut-sec";
    sec.innerHTML = "<h3>常用文件</h3>";
    const list = document.createElement("div");
    list.className = "shortcut-list";
    for (const f of d.files) {
      const btn = document.createElement("div");
      btn.className = "shortcut-item";
      btn.textContent = f.name;
      btn.onclick = () => {
        jumpTo(f.path);
        $("#shortcutsPanel").classList.add("hidden");
      };
      list.appendChild(btn);
    }
    sec.appendChild(list);
    body.appendChild(sec);
  }
  $("#shortcutsPanel").classList.remove("hidden");
};

$("#closeShortcuts").onclick = () => $("#shortcutsPanel").classList.add("hidden");

async function jumpTo(path) {
  // 展开路径直到目标
  const parts = path.split("/");
  let current = "";
  for (let i = 0; i < parts.length; i++) {
    current += (i > 0 ? "/" : "") + parts[i];
    treeState[current] = { open: true };
  }
  await loadRoot();
  // 选中目标
  const row = $(`.row[data-path="${path}"]`);
  if (row) {
    setActive(row);
    row.scrollIntoView({ block: "center" });
    const item = { path, name: parts[parts.length - 1] };
    const isSession = path.includes("sessions") && path.endsWith(".jsonl");
    if (isSession) {
      item.session = true;
      openSession(item);
    } else {
      const stat = await fetch("/api/file?path=" + encodeURIComponent(path)).then((x) =>
        x.json()
      );
      if (!stat.error) {
        item.text = true;
        openFile(item);
      }
    }
  }
}

// ========== 文件树过滤 ==========
$("#filter").oninput = (e) => {
  const q = e.target.value.toLowerCase();
  $$("#tree .row").forEach((row) => {
    const hit = !q || row.dataset.name.includes(q);
    row.style.display = hit ? "" : "none";
  });
};

$("#refresh").onclick = loadRoot;

// ========== 侧栏 / 预览 宽度拖动 ==========
(function () {
  const splitter = $("#splitter");
  const sidebar = $("#sidebar");
  let dragging = false;
  splitter.addEventListener("mousedown", (e) => {
    dragging = true;
    splitter.classList.add("dragging");
    document.body.style.userSelect = "none";
    e.preventDefault();
  });
  window.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    const min = 160;
    const max = window.innerWidth - 260;
    const w = Math.max(min, Math.min(max, e.clientX));
    sidebar.style.width = w + "px";
  });
  window.addEventListener("mouseup", () => {
    if (!dragging) return;
    dragging = false;
    splitter.classList.remove("dragging");
    document.body.style.userSelect = "";
  });
})();

// ========== 会话表格：列宽拖动 ==========
// 表格 width:100% + table-layout:fixed。只有前 4 列有显式像素宽，最后的“预览”列无宽，
// 因此自动吃掉剩余空间：默认铺满窗口、随浏览器缩放自适应，拖某列只与预览列此消彼长。
// 拖动时仅改被拖列的 style.width（rAF 节流），不动表宽 → 其它固定列不受影响。
function initColumnResize() {
  const ths = $$("#seTable thead th");
  // 只锁定前 4 列（除最后的预览列）为显式像素宽，作为拖动基准
  ths.forEach((th, i) => {
    if (i < ths.length - 1 && !th.style.width) th.style.width = th.offsetWidth + "px";
  });
  ths.forEach((th, i) => {
    if (i === ths.length - 1) return; // 最后一列（预览）不加手柄，自适应
    if (th.querySelector(".col-resize")) return;
    const handle = document.createElement("span");
    handle.className = "col-resize";
    th.appendChild(handle);
    handle.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX;
      const startW = parseFloat(th.style.width) || th.offsetWidth;
      let pending = null, raf = 0;
      handle.classList.add("active");
      document.body.style.userSelect = "none";
      document.body.style.cursor = "col-resize";
      const apply = () => { raf = 0; th.style.width = pending + "px"; };
      const onMove = (ev) => {
        pending = Math.max(40, startW + ev.clientX - startX);
        if (!raf) raf = requestAnimationFrame(apply);
      };
      const onUp = () => {
        if (raf) cancelAnimationFrame(raf);
        if (pending != null) th.style.width = pending + "px";
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        handle.classList.remove("active");
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });
  });
}

// ========== 会话：多选筛选下拉 + 右键菜单 + 会话内查找 ==========
(function initSessionControls() {
  // 多选下拉：点击 toggle 开关面板，勾选即时筛选
  function bindDrop(dropSel, toggleSel, panelSel, allLabel) {
    $(toggleSel).onclick = (e) => {
      e.stopPropagation();
      const panel = $(panelSel);
      const willOpen = panel.classList.contains("hidden");
      // 先关掉其它面板
      $$(".ms-panel").forEach((p) => p.classList.add("hidden"));
      panel.classList.toggle("hidden", !willOpen);
    };
    $(panelSel).addEventListener("click", (e) => e.stopPropagation());
    $$(panelSel + " input[type=checkbox]").forEach((cb) => {
      cb.onchange = () => {
        refreshMsToggle(toggleSel, panelSel, allLabel);
        filterSession();
      };
    });
  }
  bindDrop("#seTypeDrop", "#seTypeToggle", "#seTypePanel", "全部类型");
  bindDrop("#seRoleDrop", "#seRoleToggle", "#seRolePanel", "全部角色");
})();

// 点击空白处收起下拉面板与右键菜单
document.addEventListener("click", () => {
  $$(".ms-panel").forEach((p) => p.classList.add("hidden"));
  $("#seContextMenu").classList.add("hidden");
  $("#cvContextMenu").classList.add("hidden");
});

// ---------- 会话行右键菜单 ----------
let seCtx = { cell: null, row: null };
function openSeContextMenu(x, y, cell, row) {
  seCtx = { cell, row };
  const menu = $("#seContextMenu");
  menu.classList.remove("hidden");
  menu.style.left = x + "px";
  menu.style.top = y + "px";
}
$$("#seContextMenu .ctx-item").forEach((el) => {
  el.onclick = async (e) => {
    e.stopPropagation();
    $("#seContextMenu").classList.add("hidden");
    const { cell, row } = seCtx;
    if (!cell || !row) return;
    const action = el.dataset.seAction;
    if (action === "selectall") {
      const rng = document.createRange();
      rng.selectNodeContents(cell);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(rng);
    } else if (action === "copy") {
      try {
        const data = await fetch(`/api/session/line?path=${encodeURIComponent(currentSession.path)}&line=${row.line}`).then((x) => x.json());
        if (data.error) throw new Error(data.error);
        await navigator.clipboard.writeText(data.summary == null ? cell._shown || "" : data.summary);
        toast("已复制完整文本");
      }
      catch { toast("复制失败（浏览器限制）", true); }
    } else if (action === "editraw") {
      editLine(row.line);
    } else if (action === "deleterow") {
      deleteLine(row.line);
    }
  };
});

async function deleteConversationLine(item, sessionPath) {
  if (!confirm(`确定删除第 ${item.line} 行？（会先自动备份）`)) return;
  const result = await withLoading("删除中…", () =>
    fetch("/api/session/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: sessionPath, line: item.line }),
    }).then((response) => response.json())
  );
  if (!result.ok) { toast(result.error || "删除失败", true); return; }
  toast("已删除，备份：" + result.backup);
  sessionRowsPath = "";
  await loadConversationView();
}

$$("#cvContextMenu .ctx-item").forEach((element) => {
  element.onclick = async (event) => {
    event.stopPropagation();
    $("#cvContextMenu").classList.add("hidden");
    if (!cvContextTarget) return;
    const { element: textElement, item, sessionPath } = cvContextTarget;
    const action = element.dataset.cvAction;
    if (action === "edit") {
      beginConversationEdit(textElement, item, sessionPath);
    } else if (action === "copy") {
      try {
        await navigator.clipboard.writeText(await getConversationItemText(item, sessionPath));
        toast("已复制文本");
      } catch { toast("复制失败（浏览器限制）", true); }
    } else if (action === "copyraw") {
      try {
        const data = await fetch(`/api/session/line?path=${encodeURIComponent(sessionPath)}&line=${item.line}`).then((response) => response.json());
        if (data.error) throw new Error(data.error);
        await navigator.clipboard.writeText(data.raw || "");
        toast("已复制原始 JSON");
      } catch { toast("复制失败（浏览器限制）", true); }
    } else if (action === "editraw") {
      editLine(item.line);
    } else if (action === "deleterow") {
      deleteConversationLine(item, sessionPath);
    }
  };
});

// ---------- 会话内查找 ----------
// 搜索框常驻。可见区(row.shown)的命中在前端直接打 <mark>；被省略/超大内容里的命中
// 由服务端在完整原文里统计（/api/session/search），并把差额算到该行的省略号标记上，
// 因此上百万字符的 base64 也能被搜到。seMatches 每项 {cell, kind:'mark'|'badge'}。
// 关键：oninput 只“着色+计数”，不滚动/不抢焦点（否则中文/英文首字符会跳走、打断输入）；
//       只有 Enter / 上一个 / 下一个 才滚动定位（reveal）。
let seMatches = [];
let seIdx = -1;
let seGlobalMatches = [];
let seGlobalIdx = -1;
let seGlobalTotal = 0;
let seGlobalKey = "";
let seSearchRequestSeq = 0;
let seComposing = false;      // 输入法组词中
let seSearchTimer = null;     // 服务端计数防抖
function openSeSearch() {
  fillHistDatalist("seSearch");
  const inp = $("#seSearchInput");
  inp.focus(); inp.select();
}
function clearSeSearch() {
  $("#seSearchInput").value = "";
  seMatches = []; seIdx = -1;
  seGlobalMatches = []; seGlobalIdx = -1; seGlobalTotal = 0; seGlobalKey = "";
  seSearchRequestSeq++;
  clearTimeout(seSearchTimer);
  $$("#seTable tbody .preview").forEach((c) => renderPreviewPlain(c));
  $("#seSearchCount").textContent = "0/0";
}
// 只着色可见命中并即时计数（不 reveal）。随后防抖请求服务端计数补齐“省略部分”。
function runSeSearch() {
  const enabled = $("#seSearchOn").checked;
  const q = enabled ? $("#seSearchInput").value : "";
  seMatches = [];
  const cells = Array.from($$("#seTable tbody .preview"));
  const lq = q.toLowerCase();
  cells.forEach((cell) => {
    cell._visHits = 0;
    if (!q) { renderPreviewPlain(cell); return; }
    const shown = cell._shown || "";
    const lshown = shown.toLowerCase();
    let html = "", cursor = 0, f = 0, at;
    while ((at = lshown.indexOf(lq, f)) !== -1) {
      html += escapeHtml(shown.slice(cursor, at));
      html += "<mark>" + escapeHtml(shown.slice(at, at + q.length)) + "</mark>";
      cursor = at + q.length; f = at + q.length;
      seMatches.push({ cell, kind: "mark" });
      cell._visHits++;
    }
    html += escapeHtml(shown.slice(cursor));
    const omit = omittedCount(cell);
    if (omit > 0) html += omitBadgeHtml(omit); // 省略标记先原样渲染；服务端计数回来再决定是否高亮
    cell.innerHTML = html;
  });
  seIdx = seMatches.length ? 0 : -1;
  updateSeCount();
  paintSeCurrent(false); // 不滚动
  // 防抖请求服务端全文计数（覆盖被省略/超大内容）
  clearTimeout(seSearchTimer);
  if (q && currentSession) {
    const key = currentSession.path + "\n" + q.toLowerCase();
    if (seGlobalKey === key) {
      applySeGlobalResult({ matches: seGlobalMatches, total: seGlobalTotal }, false);
    } else {
      seGlobalMatches = []; seGlobalIdx = -1; seGlobalTotal = 0; seGlobalKey = "";
      const requestSeq = ++seSearchRequestSeq;
      $("#seSearchCount").textContent = "搜索全会话…";
      seSearchTimer = setTimeout(() => fetchSeServerCounts(q, requestSeq), 650);
    }
  }
}
async function fetchSeServerCounts(q, requestSeq) {
  if (!currentSession) return;
  const sessionPath = currentSession.path;
  let data;
  try {
    data = await fetch("/api/session/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: sessionPath, q, offset: seOffset, limit: sePageSize }),
    }).then((x) => x.json());
  } catch {
    if (requestSeq === seSearchRequestSeq) $("#seSearchCount").textContent = "搜索失败";
    return;
  }
  if (requestSeq !== seSearchRequestSeq || $("#seSearchInput").value !== q ||
      !currentSession || currentSession.path !== sessionPath) return;
  if (data.error) { $("#seSearchCount").textContent = "搜索失败"; toast(data.error, true); return; }
  seGlobalKey = sessionPath + "\n" + q.toLowerCase();
  await applySeGlobalResult(data, true);
}

async function applySeGlobalResult(data, autoJump) {
  const previousLine = seGlobalIdx >= 0 && seGlobalMatches[seGlobalIdx]
    ? seGlobalMatches[seGlobalIdx].line : null;
  seGlobalMatches = data.matches || [];
  seGlobalTotal = data.total || 0;
  if (previousLine != null) {
    seGlobalIdx = seGlobalMatches.findIndex((match) => match.line === previousLine);
  }
  const pageMatches = seGlobalMatches.filter((match) =>
    match.index >= seOffset && match.index < seOffset + sePageSize
  );
  if (seGlobalIdx < 0 && pageMatches.length) {
    seGlobalIdx = seGlobalMatches.findIndex((match) => match.line === pageMatches[0].line);
  }
  if (autoJump && !pageMatches.length && seGlobalMatches.length) {
    seGlobalIdx = 0;
    await gotoSeGlobalMatch(false);
    return;
  }
  const counts = Object.fromEntries(pageMatches.map((match) => [match.line, match.count]));
  // 依 DOM 顺序重建 seMatches：每行先放可见 mark，再按 (服务端计数 - 可见命中) 放省略 badge
  seMatches = [];
  Array.from($$("#seTable tbody tr")).forEach((tr) => {
    const cell = tr.querySelector(".preview");
    const line = tr._row ? tr._row.line : null;
    for (let i = 0; i < (cell._visHits || 0); i++) seMatches.push({ cell, kind: "mark" });
    const serverCnt = line != null ? (counts[line] || 0) : 0;
    const omitted = Math.max(0, serverCnt - (cell._visHits || 0));
    const badge = cell.querySelector(".omit-badge");
    if (omitted > 0 && badge) {
      for (let i = 0; i < omitted; i++) seMatches.push({ cell, kind: "badge" });
    } else if (badge) {
      badge.classList.remove("cur");
    }
  });
  if (seIdx >= seMatches.length) seIdx = seMatches.length ? 0 : -1;
  if (seIdx < 0 && seMatches.length) seIdx = 0;
  updateSeCount();
  paintSeCurrent(false);
}
// 打 .cur 到当前命中；reveal=true 时滚动到视野
function paintSeCurrent(reveal) {
  $$("#seTable tbody .preview mark.cur, #seTable tbody .preview .omit-badge.cur")
    .forEach((m) => m.classList.remove("cur"));
  if (seIdx >= 0 && seMatches[seIdx]) {
    const m = seMatches[seIdx];
    const els = m.kind === "badge" ? m.cell.querySelectorAll(".omit-badge") : m.cell.querySelectorAll("mark");
    let localIdx = 0;
    for (let i = 0; i < seIdx; i++) if (seMatches[i].cell === m.cell && seMatches[i].kind === m.kind) localIdx++;
    const el = els[localIdx] || els[0];
    if (el) { el.classList.add("cur"); if (reveal) el.scrollIntoView({ block: "center", behavior: "smooth" }); }
  }
  updateSeCount();
}
function updateSeCount() {
  if (seGlobalMatches.length) {
    $("#seSearchCount").textContent = `${seGlobalIdx + 1}/${seGlobalMatches.length} 条 · ${seGlobalTotal} 次`;
  } else {
    $("#seSearchCount").textContent = (seMatches.length ? seIdx + 1 : 0) + "/" + seMatches.length;
  }
}
async function gotoSeGlobalMatch(smooth = true) {
  const match = seGlobalMatches[seGlobalIdx];
  if (!match) return;
  const targetOffset = Math.floor(match.index / sePageSize) * sePageSize;
  if (targetOffset !== seOffset) {
    seOffset = targetOffset;
    await loadSessionPage({ silent: true });
  }
  const tr = Array.from($$("#seTable tbody tr")).find((row) => row._row && row._row.line === match.line);
  if (!tr) return;
  const cell = tr.querySelector(".preview");
  const localIndex = seMatches.findIndex((entry) => entry.cell === cell);
  if (localIndex >= 0) {
    seIdx = localIndex;
    paintSeCurrent(smooth);
  } else {
    tr.scrollIntoView({ block: "center", behavior: smooth ? "smooth" : "auto" });
  }
  updateSeCount();
}
async function nextSeMatch(dir) {
  if (seGlobalMatches.length) {
    seGlobalIdx = (seGlobalIdx + dir + seGlobalMatches.length) % seGlobalMatches.length;
    await gotoSeGlobalMatch(true);
    return;
  }
  if (seMatches.length) {
    seIdx = (seIdx + dir + seMatches.length) % seMatches.length;
    paintSeCurrent(true);
  }
}
const runSeSearchDebounced = debounce(runSeSearch, 180);
$("#seSearchInput").addEventListener("compositionstart", () => { seComposing = true; });
$("#seSearchInput").addEventListener("compositionend", () => { seComposing = false; runSeSearchDebounced(); });
$("#seSearchInput").addEventListener("input", () => { if (!seComposing) runSeSearchDebounced(); });
$("#seSearchInput").onkeydown = (e) => {
  if (e.key === "Enter") { if (seComposing) return; e.preventDefault(); runSeSearchDebounced.flush(); pushHist("seSearch", e.target.value); nextSeMatch(e.shiftKey ? -1 : 1); }
  else if (e.key === "Escape") { clearSeSearch(); }
};
$("#seSearchOn").onchange = () => {
  $("#seSearchInput").disabled = !$("#seSearchOn").checked;
  runSeSearch();
};
$("#seSearchNext").onclick = () => nextSeMatch(1);
$("#seSearchPrev").onclick = () => nextSeMatch(-1);
$("#seSearchClose").onclick = () => clearSeSearch();

// ========== 编辑器内搜索（可见高亮 + 上/下一个） ==========
// 搜索框常驻。关键：oninput 只“着色+计数”，不 focus/不选中/不滚动，
// 否则中文组词或英文首字符会把光标夺回文本、打断输入；只有 Enter / 上一个 /
// 下一个才真正定位（reveal：focus + 选中 + 滚动）。
let searchMatches = [];   // 每个命中在文本中的起始下标
let searchIdx = -1;
let savedHighlightHtml = null; // 搜索前的彩色高亮 HTML，清空时还原
let edComposing = false;       // 输入法组词中

function openSearch() {
  if ($("#editorPane").classList.contains("hidden")) return;
  fillHistDatalist("edSearch");
  const inp = $("#edSearchInput");
  inp.focus();
  inp.select();
}
function closeSearch() {
  // 搜索框常驻，这里等价于“清空”：清词、还原彩色语法高亮
  $("#edSearchInput").value = "";
  searchMatches = [];
  searchIdx = -1;
  if (savedHighlightHtml !== null) {
    $("#edHighlight").innerHTML = savedHighlightHtml;
    savedHighlightHtml = null;
    syncHlScroll();
  }
  updateSearchCount();
}
// 只着色 + 计数，不 reveal（不抢焦点/不滚动）
function runSearch() {
  const q = $("#edSearchOn").checked ? $("#edSearchInput").value : "";
  const text = $("#edArea").value;
  searchMatches = [];
  if (q) {
    const lc = text.toLowerCase();
    const lq = q.toLowerCase();
    let from = 0, at;
    while ((at = lc.indexOf(lq, from)) !== -1) {
      searchMatches.push(at);
      from = at + lq.length;
    }
  }
  searchIdx = searchMatches.length ? 0 : -1;
  paintMatches();
  updateSearchCount();
}
// 把命中渲染成高亮层里的 <mark>。搜索期间高亮层改为“纯文本+mark”，
// 关闭搜索后从 savedHighlightHtml 还原彩色语法高亮。
function paintMatches() {
  const hl = $("#edHighlight");
  if (savedHighlightHtml === null) savedHighlightHtml = hl.innerHTML;
  const text = $("#edArea").value;
  const q = $("#edSearchInput").value;
  if (!q || !searchMatches.length) {
    hl.textContent = text; // 无命中：纯文本，避免残留旧 mark
    syncHlScroll();
    return;
  }
  const qlen = q.length;
  let html = "", cursor = 0;
  searchMatches.forEach((pos, i) => {
    html += escapeHtml(text.slice(cursor, pos));
    const cls = i === searchIdx ? ' class="cur"' : "";
    html += `<mark${cls}>` + escapeHtml(text.slice(pos, pos + qlen)) + "</mark>";
    cursor = pos + qlen;
  });
  html += escapeHtml(text.slice(cursor));
  hl.innerHTML = html;
  syncHlScroll();
}
function syncHlScroll() {
  const area = $("#edArea");
  const hl = $("#edHighlight");
  hl.scrollTop = area.scrollTop;
  hl.scrollLeft = area.scrollLeft;
}
function updateSearchCount() {
  $("#edSearchCount").textContent =
    (searchMatches.length ? searchIdx + 1 : 0) + "/" + searchMatches.length;
}
// 定位到当前命中：更新 .cur 高亮，并用命中 <mark> 的真实像素位置滚动到视野中央
// （比按 \n 计算行号可靠——单行/长行也能正确滚动）。焦点留在搜索框，方便连续 Enter。
function gotoMatch() {
  if (searchIdx < 0) return;
  const area = $("#edArea");
  const marks = $$("#edHighlight mark");
  marks.forEach((m, i) => m.classList.toggle("cur", i === searchIdx));
  const cur = marks[searchIdx];
  if (cur) {
    const target = Math.max(0, cur.offsetTop - area.clientHeight / 2);
    area.scrollTop = target;
    const targetX = Math.max(0, cur.offsetLeft - area.clientWidth / 2);
    area.scrollLeft = targetX;
    syncHlScroll();
  }
  updateSearchCount();
}
function nextMatch(dir) {
  if (!searchMatches.length) return;
  searchIdx = (searchIdx + dir + searchMatches.length) % searchMatches.length;
  gotoMatch();
}
// 输入防抖：连续打字只在停顿后检索一次（大文件不再逐字符卡顿）；Enter 立即 flush。
const runSearchDebounced = debounce(runSearch, 180);
$("#edSearchInput").addEventListener("compositionstart", () => { edComposing = true; });
$("#edSearchInput").addEventListener("compositionend", () => { edComposing = false; runSearchDebounced(); });
$("#edSearchInput").addEventListener("input", () => { if (!edComposing) runSearchDebounced(); });
$("#edSearchInput").onkeydown = (e) => {
  if (e.key === "Enter") {
    if (edComposing) return;
    e.preventDefault();
    runSearchDebounced.flush(); // 确保命中已按最新词算好
    pushHist("edSearch", e.target.value);
    nextMatch(e.shiftKey ? -1 : 1);
  } else if (e.key === "Escape") {
    closeSearch();
    $("#edArea").focus();
  }
};
$("#edSearchOn").onchange = () => {
  $("#edSearchInput").disabled = !$("#edSearchOn").checked;
  runSearch();
};
$("#edSearchNext").onclick = () => nextMatch(1);
$("#edSearchPrev").onclick = () => nextMatch(-1);
$("#edSearchClose").onclick = () => {
  closeSearch();
  $("#edArea").focus();
};
// Ctrl+F：原始 JSON 模态打开时优先其查找 → 编辑器 → 会话表
window.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
    if (!$("#lineEditor").classList.contains("hidden")) {
      e.preventDefault();
      openLeSearch();
    } else if (!$("#editorPane").classList.contains("hidden")) {
      e.preventDefault();
      openSearch();
    } else if (!$("#sessionPane").classList.contains("hidden")) {
      e.preventDefault();
      openSeSearch();
    }
  }
});

// ========== 心跳：让一键启动器知道页面还开着 ==========
// 每 3 秒 ping 一次；页面全关后服务器超时自退出。关闭标签页时用 sendBeacon 立即通知。
function heartbeat() {
  fetch("/api/ping", { method: "POST", keepalive: true }).catch(() => {});
}
heartbeat();
setInterval(heartbeat, 3000);
window.addEventListener("pagehide", () => {
  // 尽力而为地告知即将关闭（服务器仍以超时为准，多标签页安全）
  try { navigator.sendBeacon && navigator.sendBeacon("/api/ping"); } catch (e) {}
});

// ========== 启动 ==========
loadRoot();
initColumnResize();
