import fs from "node:fs";
import path from "node:path";
import promoteIcon from "@fortawesome/fontawesome-free/svgs/solid/up-right-from-square.svg?raw";
import closeIcon from "@fortawesome/fontawesome-free/svgs/solid/xmark.svg?raw";
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  net,
  screen,
  session,
  shell,
  systemPreferences,
  type WebContentsView,
  webContents,
} from "electron";
import type { ContextMenuItemData } from "../features/context-menu/context-menu.shared";
import { logError } from "../shared/log";
import type { Bounds, TabId, WindowId } from "../shared/types";
import { capturePageScreenshot } from "./capture-page";
import { commandChord, inputChord, suggestedShortcut } from "./extension-commands";
import { unpackedExtensionId } from "./extension-identity";
import { migrateExtensionBootstrap } from "./extension-migration";
import { closePopupOnBlur } from "./extension-popup";
import { ExtensionRuntime } from "./extension-runtime";
import type { GithubSessionDiagnostics } from "./github-session-diagnostics";
import { routeShortcutsToFocus, shortcutWindow, WindowArrowKeys } from "./keyboard-routing";
import {
  askBeforeClosingWindow,
  closePageWindow,
  confirmLeave,
  confirmLeaveWindow,
  leavePromptTime,
  type PageName,
  whileShowingPage,
  windowsWithPages,
  wrapWindowLeavePrompt,
} from "./leave-prompt";
import { PageFullScreen } from "./page-full-screen";
import { PdfResponses } from "./pdf-responses";
import { checkPermission, matchesGrantedDevice } from "./permission-check";
import {
  closePagesInTurn,
  closeShowingWarning,
  oneAtATime,
  type PageToClose,
  QuitAnswers,
  QuitConfirmation,
  type ShowBeforeAskingOptions,
} from "./quit-confirmation";
import { TabBoundsAnimation } from "./tab-bounds-animation";
import { insertTabCss, removeTabCss } from "./tab-css";
import {
  closeTabContents,
  closeTabContentsAsking,
  createTabView,
  type TabWindowOpenOptions,
} from "./tab-view";
import type {
  ExtensionTabActions,
  GoBack as GoBackFromPage,
  Platform,
  PlatformDownload,
  ProtocolPromptAnswer,
  WindowOpenTarget,
} from "./types";
import { isAllowedNavigation, isAllowedUrl } from "./url-policy";
import { runWebsiteScript } from "./website-script";
import { ActivationOrigin, WM_ACTIVATE } from "./window-activation";
import { WindowArranger } from "./window-arrangement";
import { WindowContentFocus } from "./window-focus";

const ALLOWED_EXTERNAL_SCHEMES = new Set(["http:", "https:", "mailto:"]);
// Keeps a long link from making the external application prompt taller than the screen.
const MAX_PROMPT_URL_LENGTH = 300;

function isAllowedExternalUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return ALLOWED_EXTERNAL_SCHEMES.has(parsed.protocol);
  } catch {
    return false;
  }
}

// HTML for the sub-tab child window — full backdrop + close/promote buttons.
// The sub-tab WCV is added as a child view and renders on top of this HTML,
// so no hole/passthrough is needed — the backdrop covers everything and the
// WCV naturally occludes the area it covers.
function buildSubTabWindowHtml(): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<style>
*{margin:0;padding:0;box-sizing:border-box}html,body{background:transparent;overflow:hidden;width:100%;height:100%}
#backdrop{position:fixed;inset:0;background:oklch(0 0 0/0.5);border-radius:8px;opacity:0;transition:none}
#btns{position:absolute;display:flex;flex-direction:column;gap:12px;align-items:center;pointer-events:auto}
button{width:48px;height:48px;border-radius:50%;border:none;background:white;
color:oklch(0.35 0 0);font-size:1.125rem;
box-shadow:0 4px 20px oklch(0 0 0/0.25),0 1px 3px oklch(0 0 0/0.15);
cursor:pointer;display:flex;align-items:center;justify-content:center;
transition:transform 200ms cubic-bezier(0.34,1.56,0.64,1);-webkit-font-smoothing:antialiased}
button:hover{transform:scale(1.15)}button:active{transform:scale(0.95)}
button svg{height:1em;width:auto;display:block;pointer-events:none}
@media(prefers-reduced-motion:reduce){button{transition:none}button:hover,button:active{transform:none}}
</style></head><body>
<div id="backdrop"></div>
<div id="btns" style="display:none">
<button id="c" aria-label="Close sub-tab"><span aria-hidden="true">${closeIcon}</span></button>
<button id="p" aria-label="Open as tab"><span aria-hidden="true">${promoteIcon}</span></button>
</div>
<script>
var bd=document.getElementById('backdrop'),btns=document.getElementById('btns');
var pid=null,animId=null,animTimer=null,finishAnim=null,D=200;
var reducedMotion=matchMedia('(prefers-reduced-motion: reduce)');
function setParentTabId(id){pid=id}
function positionButtons(fx,fy,fw,fh){
  var gap=12,btnH=108;
  btns.style.left=(fx+fw+gap)+'px';
  btns.style.top=(fy+gap)+'px';
  btns.style.display='flex';
}
function cancelAnim(){if(animId!==null){cancelAnimationFrame(animId);animId=null}if(animTimer!==null){clearTimeout(animTimer);animTimer=null}if(finishAnim){var done=finishAnim;finishAnim=null;done()}}
function enterAnimation(fx,fy,fw,fh){
  return new Promise(function(resolve){
    cancelAnim();
    positionButtons(fx,fy,fw,fh);
    if(reducedMotion.matches){bd.style.opacity=1;resolve();return}
    finishAnim=resolve;
    function finish(){bd.style.opacity=1;cancelAnim()}
    // Window visibility changes can stop compositor callbacks. Completion must
    // also run on a timer so queued close/promote commands can still proceed.
    animTimer=setTimeout(finish,D);
    var start=performance.now();
    function tick(now){
      var t=Math.min((now-start)/D,1);
      bd.style.opacity=1-(1-t)*(1-t);
      if(t<1){animId=requestAnimationFrame(tick)}else{finish()}
    }
    animId=requestAnimationFrame(tick);
  });
}
function exitAnimation(){
  return new Promise(function(resolve){
    cancelAnim();
    if(reducedMotion.matches){bd.style.opacity=0;btns.style.display='none';resolve();return}
    finishAnim=resolve;var start=performance.now();
    function finish(){bd.style.opacity=0;btns.style.display='none';cancelAnim()}
    animTimer=setTimeout(finish,D);
    function tick(now){
      var t=Math.min((now-start)/D,1);
      bd.style.opacity=1-t*t;
      if(t<1){animId=requestAnimationFrame(tick)}else{finish()}
    }
    animId=requestAnimationFrame(tick);
  });
}
function showStatic(fx,fy,fw,fh){cancelAnim();bd.style.opacity=1;positionButtons(fx,fy,fw,fh)}
function hide(){cancelAnim();bd.style.opacity=0;btns.style.display='none'}
function updateButtons(fx,fy,fw,fh){positionButtons(fx,fy,fw,fh)}
bd.addEventListener('click',function(){if(pid)window.chiaroscuro.sendCommand('sub-tabs:close',{parentTabId:pid})});
document.getElementById('c').onclick=function(){if(pid)window.chiaroscuro.sendCommand('sub-tabs:close',{parentTabId:pid})};
document.getElementById('p').onclick=function(){if(pid)window.chiaroscuro.sendCommand('sub-tabs:promote',{parentTabId:pid})};
</script></body></html>`;
}

// Minimal HTML for the tooltip popup — transparent bg, matching app styling
const TOOLTIP_HTML = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
*{margin:0;padding:0}html,body{background:transparent;overflow:hidden}
#t{display:inline-block;padding:4px 10px;border-radius:6px;background:rgb(28,28,28,.94);
color:rgb(210,210,210);font:500 11px/1.4 system-ui,-apple-system,sans-serif;
letter-spacing:.01em;white-space:nowrap}
.a{animation:i .12s ease}@keyframes i{from{opacity:0;transform:scale(.96)}}
</style></head><body><span id="t"></span></body></html>`;

// HTML for the command palette overlay — transparent BrowserWindow on top of tab views
const COMMAND_PALETTE_HTML = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
*{margin:0;padding:0;box-sizing:border-box}
html,body{background:transparent;overflow:hidden;
  font-family:"Plus Jakarta Sans",-apple-system,system-ui,sans-serif}
#backdrop{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;
  border-radius:8px;
  background:oklch(0 0 0/.4);
  opacity:0;visibility:hidden;transition:opacity .2s cubic-bezier(0,0,.2,1),visibility 0s .2s}
#backdrop.open{opacity:1;visibility:visible;transition:opacity .2s cubic-bezier(0,0,.2,1),visibility 0s 0s}
#panel{width:560px;display:flex;flex-direction:column;
  background:rgb(22,22,26);
  border-radius:16px;border:1px solid oklch(1 0 0/.08);
  box-shadow:0 8px 32px oklch(0 0 0/.4),0 2px 8px oklch(0 0 0/.2),
    inset 0 .5px 0 oklch(1 0 0/.1),inset 0 0 0 .5px oklch(1 0 0/.06);
  opacity:0;scale:.96;transition:opacity .15s cubic-bezier(0,0,.2,1),scale .15s cubic-bezier(0,0,.2,1)}
#backdrop.open #panel{opacity:1;scale:1}
#input{width:100%;background:transparent;border:none;outline:none;
  color:oklch(1 0 0/.95);font-size:.875rem;padding:14px 18px;font-family:inherit}
#input::placeholder{color:oklch(1 0 0/.3)}
#res{padding:0 18px 8px;font-size:.6875rem;color:oklch(1 0 0/.4);display:none}
#res strong{color:oklch(1 0 0/.55)}
#suggestions{border-top:1px solid oklch(1 0 0/.07);max-height:240px;overflow-y:auto;display:none;
  scrollbar-width:thin;scrollbar-color:oklch(1 0 0/.12) transparent}
#suggestions::-webkit-scrollbar{width:5px}
#suggestions::-webkit-scrollbar-track{background:transparent}
#suggestions::-webkit-scrollbar-thumb{background:oklch(1 0 0/.12);border-radius:999px}
#suggestions::-webkit-scrollbar-thumb:hover{background:oklch(1 0 0/.25)}
.sg{display:flex;align-items:center;width:calc(100% - 10px);border:none;background:transparent;text-align:left;font-family:inherit;gap:.625rem;padding:7px 18px;cursor:pointer;
  font-size:.6875rem;border-radius:7px;margin:2px 5px;
  transition:background 80ms ease-out}
.sg:hover,.sg.sel{background:oklch(1 0 0/.1)}
.sg:active{background:oklch(1 0 0/.15)}
.sg:focus-visible{outline:2px solid oklch(1 0 0/.5);outline-offset:-2px}
#error{padding:.5rem 1.125rem;color:oklch(.8 .12 25);font-size:.75rem;display:none}
.sg .title{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:oklch(1 0 0/.55)}
.sg .url{flex-shrink:0;max-width:200px;overflow:hidden;text-overflow:ellipsis;
  white-space:nowrap;color:oklch(1 0 0/.4);font-size:.5625rem}
#hints{padding:8px 18px 10px;font-size:.6875rem;color:oklch(1 0 0/.3);
  border-top:1px solid oklch(1 0 0/.07)}
</style></head><body>
<div id="backdrop" onclick="closePalette()">
<div id="panel" onclick="event.stopPropagation()">
<input id="input" type="text" placeholder="Search or enter URL..."
  autocomplete="off" spellcheck="false" aria-label="Search or enter URL">
<div id="res"></div>
<div id="error" role="alert"></div>
<div id="suggestions"></div>
<div id="hints"></div>
</div></div>
<script>
var providerConfig=null,debounceTimer=null,suggestions=[],selIdx=-1,queryVersion=0,executionVersion=0,executing=false,editUrl=null;
var $=id=>document.getElementById(id);

// With an address, the palette edits the current tab's address instead of opening a new tab.
function resetPalette(url){
  editUrl=typeof url==='string'?url:null;
  $('input').value=editUrl||'';
  $('hints').textContent=editUrl===null
    ?'Enter = new tab \u00b7 Ctrl+Enter = current tab \u00b7 Esc = close'
    :'Enter = go \u00b7 Esc = cancel';
  $('res').style.display='none';
  $('suggestions').style.display='none';
  $('suggestions').innerHTML='';
  suggestions=[];selIdx=-1;
  ++executionVersion;
  executing=false;$('input').disabled=false;$('error').style.display='none';
  clearTimeout(debounceTimer);refreshSuggestions('');updateResolution();
  setTimeout(()=>{$('backdrop').classList.add('open');$('input').focus();$('input').select()},16);
}

function closePalette(){
  ++executionVersion;++queryVersion;
  $('backdrop').classList.remove('open');
  window.chiaroscuro.sendCommand('command-palette:hide',undefined);
}

function resolveInput(v){
  v=v.trim();if(!v)return null;
  if(/^(?:https?|file):\\/\\//i.test(v))return{type:'url',url:v};
  if(/^[A-Za-z]:[/\\\\]/.test(v))return{type:'url',url:'file:///'+v.replace(/\\\\/g,'/')};
  if(/^[^\\s]+\\.[^\\s]+$/.test(v)&&v.length>2)return{type:'url',url:'https://'+v};
  if(v.startsWith('!')){
    var parts=v.slice(1).split(/\\s+/,2),bang=parts[0]||'';
    if(providerConfig){
      var p=providerConfig.providers.find(function(x){return x.bang==='!'+bang});
      if(p)return{type:'search',provider:p.name};
    }
    return{type:'search',provider:'default'};
  }
  if(v.startsWith('/'))return{type:'builtin'};
  var name='Google';
  if(providerConfig){
    var dp=providerConfig.providers.find(function(x){return x.id===providerConfig.defaultBang});
    if(dp)name=dp.name;
  }
  return{type:'search',provider:name};
}

function updateResolution(){
  var r=resolveInput($('input').value);
  var el=$('res');
  if(!r||r.type==='builtin'){el.style.display='none';return}
  el.style.display='block';
  el.textContent=r.type==='search'?'Search with ':'Navigate to ';
  var strong=document.createElement('strong');
  strong.textContent=r.type==='search'?r.provider:r.url;
  el.appendChild(strong);
}

function renderSuggestions(){
  var el=$('suggestions');
  if(!suggestions.length){el.style.display='none';el.innerHTML='';return}
  el.style.display='block';
  el.innerHTML=suggestions.map(function(s,i){
    return '<button type="button" class="sg'+(i===selIdx?' sel':'')+'" data-i="'+i+'">'
      +'<span class="title">'+esc(s.title)+'</span>'
      +'<span class="url">'+esc(s.url)+'</span></button>';
  }).join('');
}
function esc(s){var d=document.createElement('span');d.textContent=s;return d.innerHTML}

async function execute(value,inCurrentTab,scriptId){
  if(!value.trim()||executing)return;
  var version=++executionVersion;
  executing=true;$('input').disabled=true;$('error').style.display='none';
  try{
    await window.chiaroscuro.sendCommand('command-palette:execute',{command:value,inCurrentTab:inCurrentTab,...(editUrl!==null?{editUrl:true}:{}),...(scriptId?{scriptId:scriptId}:{})});
    if(version===executionVersion)closePalette();
  }catch(error){
    if(version!==executionVersion)return;
    $('error').textContent=error.message||String(error);$('error').style.display='block';
  }finally{if(version===executionVersion){executing=false;$('input').disabled=false;$('input').focus()}}
}

function refreshSuggestions(q){
  var version=++queryVersion;
  window.chiaroscuro.sendCommand('command-palette:search-visits',{query:q})
    .then(function(r){if(version!==queryVersion)return;suggestions=r||[];renderSuggestions()})
    .catch(function(){if(version!==queryVersion)return;suggestions=[];renderSuggestions()});
}

$('input').addEventListener('input',function(){
  updateResolution();selIdx=-1;
  clearTimeout(debounceTimer);
  ++queryVersion;$('error').style.display='none';
  var q=$('input').value.trim();
  if(q.startsWith('/')||q.length<2){
    refreshSuggestions(q);
    return;
  }
  if(q.length>=2){
    debounceTimer=setTimeout(function(){
      refreshSuggestions(q);
    },150);
  }else{suggestions=[];renderSuggestions()}
});

$('input').addEventListener('keydown',function(e){
  if(e.key==='Escape'){e.preventDefault();closePalette();return}
  if(suggestions.length>0){
    if(e.key==='ArrowDown'){e.preventDefault();selIdx=Math.min(selIdx+1,suggestions.length-1);renderSuggestions();return}
    if(e.key==='ArrowUp'){e.preventDefault();selIdx=Math.max(selIdx-1,-1);renderSuggestions();return}
  }
  if(e.key==='Enter'){
    if(selIdx>=0&&suggestions[selIdx]){var s=suggestions[selIdx];execute(s.url,e.ctrlKey||e.metaKey,s.scriptId);return}
    execute($('input').value,e.ctrlKey||e.metaKey);
  }
});

$('suggestions').addEventListener('click',function(e){
  var t=e.target.closest('.sg');if(!t)return;
  var i=parseInt(t.dataset.i);if(suggestions[i])execute(suggestions[i].url,false,suggestions[i].scriptId);
});

// The palette handles Escape. Keys it handles do not go on to the browser's shortcuts (#130).
document.addEventListener('keydown',function(e){if(e.key==='Escape'){e.preventDefault();closePalette()}});
</script></body></html>`;

/** Longest wait for one page to close before quitting, beyond answering its prompt. */
const QUIT_PAGE_TIMEOUT_MS = 3_000;
/** Longest total wait for pages before quitting, excluding prompts. */
const QUIT_BUDGET_MS = 5_000;
/** Longest wait for a page that warns to be shown before asking about it. */
const SHOW_PAGE_TIMEOUT_MS = 1_000;
/** Longest wait for a page shown before asking about it to paint. */
const PAINT_TIMEOUT_MS = 500;
/** Script world for waiting on frames without touching the page's own scripts. */
const PAINT_WORLD_ID = 1_040;

/** Name a page for the leave prompt. */
function pageName(contents: Electron.WebContents): PageName {
  return { title: contents.getTitle(), url: contents.getURL() };
}

/** Resolve once each page has painted twice, or after `timeoutMs`. */
async function painted(pages: (Electron.WebContents | undefined)[], timeoutMs: number) {
  const frames = pages
    .filter((page) => page && !page.isDestroyed())
    .map((page) =>
      page
        ?.executeJavaScriptInIsolatedWorld(PAINT_WORLD_ID, [
          {
            code: "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))",
          },
        ])
        .catch(() => {}),
    );
  await within(Promise.all(frames), timeoutMs);
}

/** Resolve once `work` settles or after `timeoutMs`, whichever comes first. */
async function within(work: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work.then(
        () => {},
        () => {},
      ),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Electron reports full screen before the page has entered it, and a page can't leave what it
 * hasn't entered yet. This checks rather than listens, because pages can stop events from
 * spreading, and gives up soon, so that a later request by the page isn't undone.
 */
const PAGE_FULL_SCREEN_WORLD_ID = 1_041;
const EXIT_PAGE_FULL_SCREEN = `(() => {
  if (document.fullscreenElement) return document.exitFullscreen();
  const check = setInterval(() => {
    if (!document.fullscreenElement) return;
    clearInterval(check);
    document.exitFullscreen();
  }, 20);
  setTimeout(() => clearInterval(check), 500);
})()`;

/** Electron saves window state 200ms after it changes. */
const WINDOW_STATE_SAVE_MS = 300;
const WINDOW_LEAVE_FULL_SCREEN_MS = 2_000;

export class ElectronPlatform implements Platform {
  /** Read-only native inventory shared by HTTP discovery and Electron verification. */
  getDebugTargets(): import("../features/debug-server/targets.shared").DebugTarget[] {
    const windows = BrowserWindow.getAllWindows().filter((win) => !win.isDestroyed());
    const targets: import("../features/debug-server/targets.shared").DebugTarget[] = windows.map(
      (win) => ({
        id: `window:${win.id}`,
        kind:
          win === this.paletteWin
            ? "palette"
            : win === this.subTabWin
              ? "sub-tab-frame"
              : win === this.tooltipWin
                ? "tooltip"
                : win.webContents.getURL().includes("/out/renderer/")
                  ? "shell"
                  : "window",
        windowId: win.id,
        parentId: win.getParentWindow() ? `window:${win.getParentWindow()?.id}` : null,
        webContentsId: win.webContents.id,
        cdpTargetId: win.webContents.getOrCreateDevToolsTargetId(),
        url: win.webContents.getURL(),
        title: win.getTitle(),
        bounds: win.getBounds(),
        visible: win.isVisible() && !win.isMinimized(),
        focused: win.webContents.isFocused(),
      }),
    );
    for (const [tabId, view] of this.views) {
      if (view.webContents.isDestroyed()) continue;
      const owner = windows.find((win) => win.contentView.children.includes(view));
      const bounds = view.getBounds();
      targets.push({
        id: `tab:${tabId}`,
        kind: "tab",
        tabId,
        windowId: owner?.id ?? null,
        parentId: owner ? `window:${owner.id}` : null,
        webContentsId: view.webContents.id,
        cdpTargetId: view.webContents.getOrCreateDevToolsTargetId(),
        url: view.webContents.getURL(),
        title: view.webContents.getTitle(),
        bounds,
        visible:
          !!owner?.isVisible() && !owner.isMinimized() && bounds.width > 0 && bounds.height > 0,
        focused: view.webContents.isFocused(),
      });
    }
    return targets;
  }

  /** Only app-owned UI renderers may invoke the privileged command bus. */
  isCommandSender(sender: Electron.WebContents): boolean {
    return [this.getWin(), this.paletteWin, this.subTabWin].some(
      (win) => win && !win.isDestroyed() && win.webContents === sender,
    );
  }

  onFilesDropped(callback: (paths: string[]) => void): () => void {
    const listener = (event: Electron.IpcMainEvent, paths: unknown) => {
      if (event.senderFrame !== event.sender.mainFrame) return;
      if (!this.isCommandSender(event.sender) && !this.findTabIdByWebContents(event.sender)) return;
      if (!Array.isArray(paths) || !paths.every((value) => typeof value === "string")) return;
      callback(paths);
    };
    ipcMain.on("files:dropped", listener);
    return () => ipcMain.removeListener("files:dropped", listener);
  }

  private shortcuts = new Map<string, () => void>();
  private localShortcuts = new Map<string, () => void>();
  private websiteShortcuts = new Map<string, () => boolean>();
  private views = new Map<TabId, WebContentsView>();
  private windowFocus = new WeakMap<BrowserWindow, WindowContentFocus>();
  // Restored tabs need no native renderer until their first navigation.
  private pendingTabs = new Map<TabId, { windowId: WindowId; url: string }>();
  // Feature subscriptions per tab. They move to the new contents when a tab whose page was
  // unloaded gets a renderer again, so all feature listeners precede its navigation.
  private tabListeners = new Map<
    TabId,
    Set<{ event: string; callback: (...args: unknown[]) => void }>
  >();
  private readonly quitConfirmation = new QuitConfirmation(() => this.closePagesBeforeQuit());
  /** Tabs whose pages were closed to ask about unsaved changes, kept until the quit happens. */
  private unloadedForQuit = new Map<TabId, { url: string }>();
  /** Tabs being closed for good; quitting must not restore them. */
  private closingTabs = new Set<TabId>();
  private unloadingForQuit = new WeakSet<Electron.WebContents>();
  /** When each tab first got a page, kept when a cancelled quit gives it a new one. */
  private tabSequence = new Map<TabId, number>();
  private lastTabSequence = 0;
  private quitCancelledCallbacks = new Set<
    (details: { unloadedTabIds: TabId[]; stayedTabId?: TabId }) => void
  >();
  private showPageCallbacks = new Set<
    (tabId: TabId) => Promise<GoBackFromPage | undefined> | GoBackFromPage | undefined
  >();
  /** Pages that warn about unsaved changes are shown and asked about one at a time. */
  private readonly askInTurn = oneAtATime(QUIT_PAGE_TIMEOUT_MS, leavePromptTime);
  /** Answers given while the current quit or window close asks about pages (#151). */
  private quitAnswers: QuitAnswers<TabId | BrowserWindow> | undefined;
  /** Closes of tabs the user closes, so overlapping closes ask only once. */
  private userCloses = new WeakMap<Electron.WebContents, Promise<void>>();
  private tooltipWin: BrowserWindow | null = null;
  private paletteWin: BrowserWindow | null = null;
  private paletteParentListenersSet = false;
  private subTabWin: BrowserWindow | null = null;
  private readonly pageFullScreen = new PageFullScreen<WebContentsView>(
    () => {
      const win = this.getWin();
      return win && !win.isDestroyed() ? win : undefined;
    },
    () => this.syncSubTabWinBounds(),
  );
  private leavingPageFullScreen: Promise<void> | undefined;
  private subTabWinReady = false;
  private subTabWinParentListenersSet = false;
  private subTabWinContentBounds: Bounds | null = null;
  /** Quitting or closing the browser window closes the sub-tab window as well. */
  private subTabWinParentClosing = false;
  /** The sub-tab window had keyboard focus when the command palette opened over it. */
  private paletteOverSubTab = false;
  /** The sub-tab window had keyboard focus when the app was last deactivated or minimized. */
  private subTabWinHadFocus = false;
  /** Whether a click on the browser window activated it, rather than the taskbar or a program (#131). */
  private readonly subTabWinParentActivation = new ActivationOrigin();
  /** Windows' window keys pressed in the sub-tab window (#129, #134). */
  private readonly subTabWinArrows = new WindowArrowKeys();
  /** Acting on a window key, which can briefly activate the browser window. */
  private forwardingWindowArrow = false;
  private readonly windowArrangers = new WeakMap<BrowserWindow, WindowArranger>();
  private tabBoundsAnimations = new TabBoundsAnimation();
  private subTabWindowTransition = 0;
  private pendingPaletteJs: string | null = null;
  private permissionRequestHandler:
    | ((
        tabId: TabId,
        permission: string,
        details: { requestingUrl: string; isMainFrame: boolean; mediaTypes?: string[] },
      ) => Promise<boolean>)
    | undefined;
  private permissionCheckHandler:
    | ((
        tabId: TabId | null,
        permission: string,
        requestingOrigin: string,
        details: { mediaType?: string },
      ) => boolean)
    | undefined;
  private sessionsWithHandlers = new WeakSet<Electron.Session>();
  private pdfResponses = new PdfResponses();
  private deviceSelectedCallback: ((deviceType: string, origin: string) => void) | undefined;
  // origin → Array<{deviceType, device}> for setDevicePermissionHandler
  private grantedDevices = new Map<string, Array<{ deviceType: string; device: unknown }>>();
  private zoomIpcHooked = false;
  private protocolRequestCallback: ((url: string, origin: string) => void) | undefined;
  private windowOpenCallback:
    | ((url: string, sourceTabId: TabId, disposition: string) => WindowOpenTarget | undefined)
    | undefined;
  private navigationBlockCallback:
    | ((
        tabId: TabId,
        targetUrl: string,
        currentUrl: string,
        type: "navigate" | "redirect" | "frame-navigate" | "new-tab" | "new-window",
      ) => boolean)
    | undefined;

  constructor(
    private getActiveWindowId: () => WindowId | undefined,
    private readonly sessionDiagnostics?: GithubSessionDiagnostics,
  ) {
    // A pop-up the user closes while a quit asks shares the quit's answers (#151).
    wrapWindowLeavePrompt((win, ask) => this.quitAnswers?.ask(win, win, ask) ?? ask());
  }

  private getWin(windowId?: WindowId): BrowserWindow | undefined {
    const id = windowId ?? this.getActiveWindowId();
    if (!id) return undefined;
    return BrowserWindow.fromId(Number(id)) ?? undefined;
  }

  /**
   * Return keyboard focus to the page shown in this window when the user switches back to it.
   * With `framesPage`, the window's own contents only frame the page it shows, which then takes
   * focus instead of them.
   */
  private contentFocus(win: BrowserWindow, framesPage = false): WindowContentFocus {
    let focus = this.windowFocus.get(win);
    if (!focus) {
      const shown = (view: WebContentsView) => {
        if (!win.contentView.children.includes(view)) return false;
        const { width, height } = view.getBounds();
        return width > 0 && height > 0;
      };
      focus = new WindowContentFocus(
        win,
        (contents) =>
          [...this.views.values()].some((view) => view.webContents === contents && shown(view)),
        framesPage
          ? () => {
              // The topmost page shown.
              const views = new Set<unknown>(this.views.values());
              const page = [...win.contentView.children]
                .reverse()
                .find((view) => views.has(view) && shown(view as WebContentsView));
              return (page as WebContentsView | undefined)?.webContents;
            }
          : undefined,
      );
      this.windowFocus.set(win, focus);
    }
    return focus;
  }

  private getView(tabId: TabId): WebContentsView | undefined {
    return this.views.get(tabId);
  }

  // ── Window management ───────────────────────────────────────────

  async createWindow(): Promise<WindowId> {
    throw new Error("Not implemented: createWindow");
  }

  async closeWindow(windowId: WindowId): Promise<void> {
    this.getWin(windowId)?.close();
  }

  async minimizeWindow(windowId: WindowId): Promise<void> {
    this.getWin(windowId)?.minimize();
  }

  async maximizeWindow(windowId: WindowId): Promise<void> {
    this.getWin(windowId)?.maximize();
  }

  async unmaximizeWindow(windowId: WindowId): Promise<void> {
    this.getWin(windowId)?.unmaximize();
  }

  isWindowMaximized(windowId: WindowId): boolean {
    return this.getWin(windowId)?.isMaximized() ?? false;
  }

  isWindowFullScreen(windowId: WindowId): boolean {
    return this.getWin(windowId)?.isFullScreen() ?? false;
  }

  async leaveWindowFullScreen(windowId: WindowId): Promise<void> {
    this.pageFullScreen.exit();
    this.getWin(windowId)?.setFullScreen(false);
  }

  /**
   * Windows remember full screen across restarts, but the page that asked for it won't be back.
   * Resolves once Electron has saved the state the window returned to.
   */
  private async exitPageFullScreen(): Promise<void> {
    this.pageFullScreen.exit();
    const win = this.getWin();
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    // Some window managers leave full screen a moment after being asked.
    const deadline = Date.now() + WINDOW_LEAVE_FULL_SCREEN_MS;
    while (win && !win.isDestroyed() && win.isFullScreen() && Date.now() < deadline) await wait(50);
    await wait(WINDOW_STATE_SAVE_MS);
  }

  async focusWindow(windowId: WindowId): Promise<void> {
    this.getWin(windowId)?.focus();
  }

  getWindowBounds(windowId: WindowId): Bounds | undefined {
    return this.getWin(windowId)?.getBounds();
  }

  setWindowBounds(windowId: WindowId, bounds: Bounds): void {
    this.getWin(windowId)?.setBounds({
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.round(bounds.width),
      height: Math.round(bounds.height),
    });
  }

  // ── Tab/WebContentsView management ──────────────────────────────

  async createTab(
    windowId: WindowId,
    url: string,
    existingTabId?: TabId,
    options?: { lazy?: boolean; cloneFrom?: TabId },
  ): Promise<TabId> {
    if (!this.getWin(windowId)) throw new Error("No window found");
    if (!isAllowedUrl(url, "internal")) throw new Error(`Blocked URL scheme: ${url}`);
    if (options?.cloneFrom) this.materializeTab(options.cloneFrom);
    // Extension APIs currently identify tabs by native WebContents IDs. Preserve
    // their complete tab inventory whenever an extension is loaded.
    if (options?.lazy && !options.cloneFrom && this.extensions.getAllExtensions().length === 0) {
      const tabId = existingTabId ?? (crypto.randomUUID() as TabId);
      this.pendingTabs.set(tabId, { windowId, url });
      return tabId;
    }
    return this.createNativeTab(windowId, url, existingTabId, options);
  }

  private materializeTab(tabId: TabId): void {
    const pending = this.pendingTabs.get(tabId);
    if (!pending) return;
    // Native construction is synchronous: no concurrent activation can create
    // a second view, and subscriptions are attached before loadURL is called.
    this.createNativeTab(pending.windowId, pending.url, tabId, { lazy: true });
    this.pendingTabs.delete(tabId);
  }

  private createNativeTab(
    windowId: WindowId,
    url: string,
    existingTabId?: TabId,
    options?: { lazy?: boolean; cloneFrom?: TabId },
    windowOpenOptions?: TabWindowOpenOptions,
  ): TabId {
    const win = this.getWin(windowId);
    if (!win) throw new Error("No window found");

    const source = options?.cloneFrom ? this.views.get(options.cloneFrom)?.webContents : undefined;
    if (options?.cloneFrom && (!source || source.isDestroyed())) {
      throw new Error("Cannot duplicate a missing tab");
    }
    if (!isAllowedUrl(url, "internal")) throw new Error(`Blocked URL scheme: ${url}`);
    // Prepare identity before construction; clones retain their source session.
    this.prepareSession(source?.session ?? session.defaultSession);
    const tabId = existingTabId ?? (crypto.randomUUID() as TabId);
    const view = createTabView(source, windowOpenOptions);

    // Match the CSS border-radius of the content area (--radius = 0.5rem = 8px)
    this.pageFullScreen.setBorderRadius(view, 8);
    this.followPageFullScreen(view);

    this.views.set(tabId, view);
    if (!this.tabSequence.has(tabId)) this.tabSequence.set(tabId, ++this.lastTabSequence);
    this.extensionRuntime?.addTab(tabId, view.webContents, win);
    win.contentView.addChildView(view);
    this.contentFocus(win).track(view.webContents);

    // Hide initially — caller will activate
    view.setBounds({ x: 0, y: 0, width: 0, height: 0 });

    view.webContents.setWindowOpenHandler(({ url, disposition, referrer, postBody }) => {
      // Check per-tab navigation blocking for new tabs/windows
      if (this.navigationBlockCallback) {
        const currentUrl = view.webContents.getURL();
        const blockType =
          disposition === "foreground-tab" || disposition === "background-tab"
            ? ("new-tab" as const)
            : ("new-window" as const);
        if (this.navigationBlockCallback(tabId, url, currentUrl, blockType)) {
          return { action: "deny" as const };
        }
      }

      if (isAllowedNavigation(url, view.webContents.getURL())) {
        // Let registered callback handle it (sub-tabs for links, etc.)
        const target = this.windowOpenCallback?.(url, tabId, disposition);
        if (target) {
          // Denying after creating our own view makes window.open() return null.
          // Sites then take their blocked-popup fallback and navigate a second time.
          return {
            action: "allow" as const,
            outlivesOpener: true,
            createWindow: (options: TabWindowOpenOptions) => {
              // Reuse Chromium's guest so window.open receives its actual WindowProxy.
              const openedTabId = this.createNativeTab(
                target.windowId,
                url,
                undefined,
                { lazy: true },
                options,
              );
              target.onCreated(openedTabId);
              const openedView = this.views.get(openedTabId);
              if (!openedView) throw new Error("Missing window-open view");
              // A page can close its WindowProxy directly. Remove its native view before
              // Electron destroys it, then let its current feature owner remove metadata.
              // Electron emits this internal event before destruction but omits its type.
              const openedContents = openedView.webContents;
              const nativeEvents: NodeJS.EventEmitter = openedContents;
              nativeEvents.on("close", () => {
                if (this.closingTabs.has(openedTabId) || this.unloadingForQuit.has(openedContents))
                  return;
                if (this.removeClosedView(openedTabId, openedView)) {
                  this.tabSequence.delete(openedTabId);
                  this.tabListeners.delete(openedTabId);
                  target.onClosed(openedTabId);
                }
              });
              // Links without an opener (e.g. rel=noopener) have no guest to navigate.
              if (!options.webContents) {
                void openedView.webContents
                  .loadURL(url, {
                    httpReferrer: referrer,
                    ...(postBody && {
                      postData: postBody.data,
                      extraHeaders: `content-type: ${postBody.contentType}${postBody.boundary ? `; boundary=${postBody.boundary}` : ""}`,
                    }),
                  })
                  .catch(logError("platform", "load window-open link"));
              }
              return openedView.webContents;
            },
          };
        }
        // Fallback: open as a real popup window so window.opener works
        // (needed for OAuth flows, payment windows, etc.)
        const parent = this.getWin();
        return {
          action: "allow" as const,
          overrideBrowserWindowOptions: {
            parent,
            webPreferences: { sandbox: true, contextIsolation: true },
          },
        };
      }
      if (this.protocolRequestCallback) {
        try {
          const parsed = new URL(url);
          if (
            parsed.protocol &&
            parsed.protocol !== "about:" &&
            parsed.protocol !== "data:" &&
            parsed.protocol !== "file:"
          ) {
            const currentUrl = view.webContents.getURL();
            const origin = currentUrl ? new URL(currentUrl).origin : "";
            this.protocolRequestCallback(url, origin);
          }
        } catch {
          // Invalid URL — ignore
        }
      }
      return { action: "deny" as const };
    });

    // Secure popup windows created by the above handler — guard navigation
    // and prevent nested popups from escaping to disallowed URLs.
    view.webContents.on("did-create-window", (popupWin) => {
      const wc = popupWin.webContents;

      wc.setWindowOpenHandler(({ url: childUrl }) => {
        if (isAllowedNavigation(childUrl, wc.getURL())) {
          wc.loadURL(childUrl);
        }
        return { action: "deny" as const };
      });

      wc.on("will-navigate", (event, navUrl) => {
        if (!isAllowedNavigation(navUrl, event.initiator?.url ?? "")) {
          event.preventDefault();
        }
      });

      // The popup is a window of its own: the browser's shortcuts do nothing in it (see
      // `shortcutWindow`). It keeps the hidden menu: on Windows, the menu's accelerators of a window
      // without one reach the browser window that owns it, which then takes focus (#115).
      popupWin.setAutoHideMenuBar(false);
      popupWin.setMenuBarVisibility(false);
      askBeforeClosingWindow(popupWin, () => pageName(wc));
    });

    view.webContents.on("will-navigate", (event, navUrl) => {
      if (!isAllowedNavigation(navUrl, event.initiator?.url ?? "")) {
        event.preventDefault();
        try {
          const parsed = new URL(navUrl);
          // Notify listeners about non-standard protocol navigation
          if (
            this.protocolRequestCallback &&
            parsed.protocol &&
            parsed.protocol !== "about:" &&
            parsed.protocol !== "data:" &&
            parsed.protocol !== "file:"
          ) {
            const currentUrl = view.webContents.getURL();
            const origin = currentUrl ? new URL(currentUrl).origin : "";
            this.protocolRequestCallback(navUrl, origin);
          }
        } catch {
          // Invalid URL — ignore
        }
        return;
      }

      // Per-tab navigation blocking
      if (this.navigationBlockCallback) {
        const currentUrl = view.webContents.getURL();
        if (this.navigationBlockCallback(tabId, navUrl, currentUrl, "navigate")) {
          event.preventDefault();
        }
      }
    });

    view.webContents.on("will-redirect", (event, navUrl) => {
      if (this.navigationBlockCallback) {
        const currentUrl = view.webContents.getURL();
        if (this.navigationBlockCallback(tabId, navUrl, currentUrl, "redirect")) {
          event.preventDefault();
        }
      }
    });

    view.webContents.on("will-frame-navigate", (details) => {
      // Only handle sub-frame navigation; main-frame is covered by will-navigate
      if (!details.isMainFrame && this.navigationBlockCallback) {
        const currentUrl = view.webContents.getURL();
        if (this.navigationBlockCallback(tabId, details.url, currentUrl, "frame-navigate")) {
          details.preventDefault();
        }
      }
    });

    this.hookWebContents(view.webContents);

    // A tab whose page was unloaded keeps its feature subscriptions.
    for (const { event, callback } of this.tabListeners.get(tabId) ?? []) {
      // biome-ignore lint/suspicious/noExplicitAny: Electron event names are dynamic
      view.webContents.on(event as any, callback as any);
    }

    // The tab preload applies Ctrl+wheel zoom via webFrame and sends
    // the resulting level here. We re-emit as a synthetic zoom-changed
    // event so the zoom feature can read the new level and update state.
    if (!this.zoomIpcHooked) {
      ipcMain.on("tab:zoom-applied", (event: Electron.IpcMainEvent) => {
        if (Array.from(this.views.values()).some((v) => v.webContents === event.sender)) {
          event.sender.emit("zoom-changed");
        }
      });
      this.zoomIpcHooked = true;
    }

    if (!options?.lazy) {
      // Reload the cloned controller entry without appending a URL or losing forward history.
      // A restored, unloaded source has no native history yet.
      if (source?.getURL()) view.webContents.reload();
      else view.webContents.loadURL(url);
    }

    return tabId;
  }

  async closeTab(tabId: TabId, { showBeforeAsking = false } = {}): Promise<void> {
    this.pendingTabs.delete(tabId);
    this.unloadedForQuit.delete(tabId);
    const view = this.views.get(tabId);
    if (!view) {
      this.tabListeners.delete(tabId);
      this.tabSequence.delete(tabId);
      return;
    }
    this.tabBoundsAnimations.cancel(view);

    // Keep ownership intact if the user stays on a page that vetoes beforeunload.
    // Native close is synchronous; only the destroyed event establishes completion.
    const contents = view.webContents;
    this.closingTabs.add(tabId);
    try {
      let closing = this.userCloses.get(contents);
      if (!closing) {
        closing = (
          showBeforeAsking && !this.isViewShown(view)
            ? this.closeHiddenTab(tabId, contents)
            : closeTabContentsAsking(contents, this.askAboutTab(tabId, contents))
        ).finally(() => this.userCloses.delete(contents));
        this.userCloses.set(contents, closing);
      }
      await closing;
    } finally {
      this.closingTabs.delete(tabId);
    }

    this.removeClosedView(tabId, view);
    // Quitting may have been asking about this page at the same time.
    this.unloadedForQuit.delete(tabId);
    this.tabListeners.delete(tabId);
    this.tabSequence.delete(tabId);
  }

  /**
   * Ask whether to leave a tab the user closes. While a quit asks about pages, or if it was
   * asking when the user closed the tab, the answer is shared with it (#151): the quit does not
   * ask again, and staying cancels it. An answer the quit already got is not asked again.
   */
  private askAboutTab(tabId: TabId, contents: Electron.WebContents): () => boolean {
    const requestedWhileQuitting = this.quitAnswers;
    return () => {
      const ask = () => confirmLeave(this.getWin(), pageName(contents));
      const answers = this.quitAnswers ?? requestedWhileQuitting;
      return answers ? answers.ask(contents, tabId, ask) : ask();
    };
  }

  /**
   * Close a tab that is not shown, as from the sidebar or by clearing ephemeral tabs (#150). If
   * its page warns about unsaved changes, it is shown before asking, as when quitting, and the
   * user is then returned to the page they were on, whether they leave or stay. While a quit
   * asks about pages, the quit decides what is shown instead.
   */
  private closeHiddenTab(tabId: TabId, contents: Electron.WebContents): Promise<void> {
    const requestedWhileQuitting = this.quitAnswers;
    // A quit still asking about pages decides what is shown, as does a confirmed quit, and
    // staying on this page cancelled the quit, which shows the page. Once the quit was
    // cancelled on another page, go back as usual.
    const quitShowsPages = () => {
      if (this.quitConfirmation.settled) return true;
      const answers = this.quitAnswers ?? requestedWhileQuitting;
      return answers !== undefined && (!answers.cancelled || answers.stayedOn === tabId);
    };
    return closeShowingWarning(
      {
        close: (leave) => closeTabContents(contents, leave, { asks: false }),
        show: async () => {
          const goBack = await this.showTabToAsk(tabId, contents);
          return () => (quitShowsPages() ? Promise.resolve() : this.goBackAfterAsking(goBack));
        },
        ask: this.askAboutTab(tabId, contents),
        answered: () => (this.quitAnswers ?? requestedWhileQuitting)?.answer(contents),
        closed: () => contents.isDestroyed(),
      },
      {
        confirmed: () => this.quitConfirmation.settled,
        // The user asked to close the tab, so it is asked about unless a quit was confirmed.
        asking: () => true,
        inTurn: (action) => this.askInTurn(action),
      },
    );
  }

  // ── Quitting ────────────────────────────────────────────────────

  /** Closing the browser window or quitting may proceed without asking about pages. */
  get quitConfirmed(): boolean {
    return this.quitConfirmation.settled;
  }

  async confirmQuit(): Promise<boolean> {
    // Every way of closing the window or quitting asks first, updates included.
    if (this.pageFullScreen.isActive) {
      this.leavingPageFullScreen = this.exitPageFullScreen().finally(() => {
        this.leavingPageFullScreen = undefined;
      });
    }
    await this.leavingPageFullScreen;
    return this.quitConfirmation.confirm();
  }

  cancelQuit(): void {
    this.quitConfirmation.cancel();
    this.restoreUnloadedTabs();
  }

  quit(): void {
    app.quit();
  }

  /** Quit without asking about unsaved changes, because the operating system ends the session. */
  skipQuitConfirmation(): void {
    this.pageFullScreen.exit();
    this.quitConfirmation.skip();
  }

  onQuitCancelled(
    callback: (details: { unloadedTabIds: TabId[]; stayedTabId?: TabId }) => void,
  ): () => void {
    this.quitCancelledCallbacks.add(callback);
    return () => this.quitCancelledCallbacks.delete(callback);
  }

  /**
   * Close every page, asking about each one that warns about unsaved changes. Pop-up and
   * extension windows go first, newest first, because closing the page that opened a pop-up
   * destroys it without asking. Shown pages follow, the sub-tab on top before the tab beneath
   * it: the user is likeliest to be editing them, and staying on one keeps the pages after it.
   * Each page that warns is shown before it is asked about (`closeShowingWarning`).
   */
  private async closePagesBeforeQuit(): Promise<boolean> {
    const answers = new QuitAnswers<TabId | BrowserWindow>();
    this.quitAnswers = answers;
    try {
      return await this.closePagesAsking(answers);
    } finally {
      if (this.quitAnswers === answers) this.quitAnswers = undefined;
    }
  }

  private async closePagesAsking(answers: QuitAnswers<TabId | BrowserWindow>): Promise<boolean> {
    const showBeforeAsking: ShowBeforeAskingOptions = {
      confirmed: () => this.quitConfirmation.settled,
      // Staying on a tab the user closed meanwhile cancels the quit too.
      asking: () => this.quitConfirmation.asking && !answers.cancelled,
      inTurn: (action) => this.askInTurn(action),
    };
    const subTabWin = this.subTabWin && !this.subTabWin.isDestroyed() ? this.subTabWin : null;
    const subTab: PageToClose<TabId | BrowserWindow>[] = [];
    const shown: PageToClose<TabId | BrowserWindow>[] = [];
    const hidden: PageToClose<TabId | BrowserWindow>[] = [];
    for (const [tabId, view] of this.views) {
      const contents = view.webContents;
      // Crashed pages and views that never loaded a page have nothing to lose.
      if (contents.isDestroyed() || contents.isCrashed() || !contents.getURL()) continue;
      const page = {
        id: tabId,
        close: () => this.unloadTabForQuit(tabId, view, answers, showBeforeAsking),
      };
      if (!this.isViewShown(view)) hidden.push(page);
      else if (subTabWin?.contentView.children.includes(view)) subTab.push(page);
      else shown.push(page);
    }
    const windows = windowsWithPages()
      .reverse()
      .map((win) => ({
        id: win,
        close: () =>
          closeShowingWarning(
            {
              close: (leave) => closePageWindow(win, leave),
              show: async () => {
                await this.showWindowToAsk(win);
                return undefined;
              },
              ask: () => answers.ask(win, win, () => confirmLeaveWindow(win)),
              answered: () => answers.answer(win),
              closed: () => win.isDestroyed(),
            },
            showBeforeAsking,
          ),
      }));
    // Newest hidden pages first, so a sub-tab is asked about before the one beneath it.
    const sequence = (page: PageToClose<TabId | BrowserWindow>) =>
      this.tabSequence.get(page.id as TabId) ?? 0;
    hidden.sort((a, b) => sequence(b) - sequence(a));
    const result = await closePagesInTurn([...windows, ...subTab, ...shown, ...hidden], {
      pageTimeoutMs: QUIT_PAGE_TIMEOUT_MS,
      budgetMs: QUIT_BUDGET_MS,
      promptTime: leavePromptTime,
      stayed: answers.stayed,
    });
    if (result.left) return true;
    const { stayedOn } = result;
    if (stayedOn instanceof BrowserWindow) {
      if (!stayedOn.isDestroyed()) stayedOn.focus();
      this.restoreUnloadedTabs();
    } else {
      this.restoreUnloadedTabs(stayedOn);
    }
    return false;
  }

  private isViewShown(view: WebContentsView): boolean {
    const { width, height } = view.getBounds();
    if (width === 0 || height === 0) return false;
    return [this.getWin(), this.subTabWin].some(
      (win) =>
        win &&
        !win.isDestroyed() &&
        win.isVisible() &&
        !win.isMinimized() &&
        win.contentView.children.includes(view),
    );
  }

  onShowPageBeforeAsking(
    callback: (tabId: TabId) => Promise<GoBackFromPage | undefined> | GoBackFromPage | undefined,
  ): () => void {
    this.showPageCallbacks.add(callback);
    return () => this.showPageCallbacks.delete(callback);
  }

  /**
   * Show a tab or sub-tab before asking whether to leave it, and wait until it has painted:
   * the window cannot repaint while the prompt is open. Resolves with how to go back.
   */
  private showTabToAsk(tabId: TabId, contents: Electron.WebContents): Promise<GoBackFromPage[]> {
    return whileShowingPage(async () => {
      const win = this.getWin();
      if (win?.isMinimized()) win.restore();
      const goBack: GoBackFromPage[] = [];
      const show = async () => {
        for (const callback of this.showPageCallbacks) {
          const back = await callback(tabId);
          if (back) goBack.push(back);
        }
      };
      await within(show().catch(logError("quit", "show page before asking")), SHOW_PAGE_TIMEOUT_MS);
      const subTabWin = this.subTabWin?.isDestroyed() ? null : this.subTabWin;
      await painted([contents, win?.webContents, subTabWin?.webContents], PAINT_TIMEOUT_MS);
      return goBack;
    });
  }

  /** Go back to what was shown before a page was shown to ask about it. Waits only briefly. */
  private goBackAfterAsking(goBack: GoBackFromPage[]): Promise<void> {
    return whileShowingPage(async () => {
      const back = async () => {
        for (const step of goBack) await step();
      };
      await within(back().catch(logError("tabs", "go back after asking")), SHOW_PAGE_TIMEOUT_MS);
    });
  }

  /** Bring a pop-up or extension window to the front before asking whether to leave it. */
  private showWindowToAsk(win: BrowserWindow): Promise<void> {
    return whileShowingPage(async () => {
      if (win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      await painted([win.webContents], PAINT_TIMEOUT_MS);
    });
  }

  /** Close a tab's page to run its unsaved-changes warning. The tab itself stays. */
  private async unloadTabForQuit(
    tabId: TabId,
    view: WebContentsView,
    answers: QuitAnswers<TabId | BrowserWindow>,
    showBeforeAsking: ShowBeforeAskingOptions,
  ): Promise<void> {
    // The page list was captured before asynchronous prompts; a script may have closed it.
    if (this.views.get(tabId) !== view) return;
    const contents = view.webContents;
    if (!contents || contents.isDestroyed()) return;
    const url = contents.getURL();
    this.unloadingForQuit.add(contents);
    try {
      await closeShowingWarning(
        {
          close: (leave) => closeTabContents(contents, leave, { asks: false }),
          // The quit shows the next page, or the page stayed on, so it does not go back.
          show: async () => {
            await this.showTabToAsk(tabId, contents);
            return undefined;
          },
          ask: () =>
            answers.ask(contents, tabId, () => confirmLeave(this.getWin(), pageName(contents))),
          answered: () => answers.answer(contents),
          closed: () => contents.isDestroyed(),
        },
        showBeforeAsking,
      );
      // A tab the user closed at the same time is gone for good.
      if (this.closingTabs.has(tabId) || !this.removeClosedView(tabId, view)) return;
      this.unloadedForQuit.set(tabId, { url });
      // The page took longer to close than quitting waited, and the user has since stayed.
      if (!this.quitConfirmation.settled && !this.quitConfirmation.asking)
        this.restoreUnloadedTabs();
    } finally {
      this.unloadingForQuit.delete(contents);
    }
  }

  /**
   * Keep tabs whose pages were closed by a quit that did not happen. They become unloaded tabs,
   * like restored ones, and load again when shown.
   */
  private restoreUnloadedTabs(stayedTabId?: TabId): void {
    const unloadedTabIds = [...this.unloadedForQuit.keys()];
    const windowId = this.getActiveWindowId();
    for (const [tabId, { url }] of this.unloadedForQuit) {
      if (!windowId || !this.getWin(windowId)) break;
      if (this.views.has(tabId) || this.pendingTabs.has(tabId) || this.closingTabs.has(tabId))
        continue;
      // Extensions identify tabs by native contents, so they keep a renderer.
      if (this.extensions.getAllExtensions().length === 0) {
        this.pendingTabs.set(tabId, { windowId, url });
        continue;
      }
      try {
        this.createNativeTab(windowId, url, tabId, { lazy: true });
      } catch (error) {
        logError("quit", "restore unloaded tab")(error);
      }
    }
    this.unloadedForQuit.clear();
    if (unloadedTabIds.length === 0 && !stayedTabId) return;
    for (const callback of this.quitCancelledCallbacks) callback({ unloadedTabIds, stayedTabId });
  }

  private followPageFullScreen(view: WebContentsView): void {
    const contents = view.webContents;
    contents.on("enter-html-full-screen", () => {
      const inOverlay =
        this.subTabWin &&
        !this.subTabWin.isDestroyed() &&
        this.subTabWin.contentView.children.includes(view);
      const overlay = inOverlay ? (this.subTabWin ?? undefined) : undefined;
      const hadFocus = overlay?.isFocused();
      this.pageFullScreen.enter(view, {
        overlay,
        exitPage: () => {
          if (contents.isDestroyed()) return;
          // Out of the page's reach: it could replace exitFullscreen with its own code otherwise.
          contents
            .executeJavaScriptInIsolatedWorld(PAGE_FULL_SCREEN_WORLD_ID, [
              { code: EXIT_PAGE_FULL_SCREEN },
            ])
            .catch(() => {});
        },
      });
      // Making the browser window full screen activates it, and Escape must still reach the page.
      if (overlay && hadFocus) this.contentFocus(overlay).activate(contents);
      // The sub-tab open over this page would cover it, and the page can't be used meanwhile.
      if (!overlay && this.subTabWinContentBounds) this.pageFullScreen.exit(view);
    });
    contents.on("leave-html-full-screen", () => this.pageFullScreen.left(view));
  }

  /** Forget a view whose contents were destroyed, unless the tab already has another one. */
  private removeClosedView(tabId: TabId, view: WebContentsView): boolean {
    if (this.views.get(tabId) !== view) return false;
    this.tabBoundsAnimations.cancel(view);
    this.pageFullScreen.closed(view);
    // Remove from whichever window owns the view (main or sub-tab child window)
    for (const win of [this.getWin(), this.subTabWin]) {
      if (!win || win.isDestroyed()) continue;
      try {
        win.contentView.removeChildView(view);
      } catch {
        // may not be a child of this window
      }
    }
    this.views.delete(tabId);
    return true;
  }

  async navigateTab(tabId: TabId, url: string): Promise<void> {
    if (!isAllowedUrl(url, "internal")) return;
    this.materializeTab(tabId);
    const view = this.views.get(tabId);
    if (!view) return;
    view.webContents.loadURL(url);
  }

  isTabLoading(tabId: TabId): boolean {
    const contents = this.views.get(tabId)?.webContents;
    return !contents || contents.isDestroyed() || contents.isLoadingMainFrame();
  }

  getTabUrl(tabId: TabId): string | undefined {
    return this.views.get(tabId)?.webContents.getURL() || undefined;
  }

  getTabTitle(tabId: TabId): string | undefined {
    return this.views.get(tabId)?.webContents.getTitle() || undefined;
  }

  getPdfResponseUrl(tabId: TabId): string | undefined {
    const contents = this.views.get(tabId)?.webContents;
    return contents && !contents.isDestroyed() ? this.pdfResponses.getUrl(contents) : undefined;
  }

  setTabBounds(tabId: TabId, bounds: Bounds): void {
    const view = this.views.get(tabId);
    if (!view) return;
    this.tabBoundsAnimations.cancel(view);
    const rounded = {
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.round(bounds.width),
      height: Math.round(bounds.height),
    };
    if (!this.pageFullScreen.holdBounds(view, rounded)) view.setBounds(rounded);
  }

  setTabBorderRadius(tabId: TabId, radius: number): void {
    const view = this.views.get(tabId);
    if (!view) return;
    this.pageFullScreen.setBorderRadius(view, Math.round(radius));
  }

  setTabBackgroundColor(tabId: TabId, color: string): void {
    const view = this.views.get(tabId);
    if (!view) return;
    view.setBackgroundColor(color);
  }

  hideTab(tabId: TabId): void {
    const view = this.views.get(tabId);
    if (!view) return;
    this.tabBoundsAnimations.cancel(view);
    this.pageFullScreen.exit(view);
    view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
  }

  hideAllTabs(): void {
    for (const [tabId] of this.views) {
      this.hideTab(tabId);
    }
  }

  onTabEvent(tabId: TabId, event: string, callback: (...args: unknown[]) => void): () => void {
    if (!this.views.has(tabId) && !this.pendingTabs.has(tabId) && !this.unloadedForQuit.has(tabId))
      return () => {};
    const listener = { event, callback };
    let listeners = this.tabListeners.get(tabId);
    if (!listeners) {
      listeners = new Set();
      this.tabListeners.set(tabId, listeners);
    }
    listeners.add(listener);
    const subscribed = this.views.get(tabId)?.webContents;
    // biome-ignore lint/suspicious/noExplicitAny: Electron event names are dynamic
    subscribed?.on(event as any, callback as any);
    return () => {
      listeners.delete(listener);
      // The tab may have received new contents since subscription.
      for (const contents of new Set([subscribed, this.views.get(tabId)?.webContents])) {
        if (!contents || contents.isDestroyed()) continue;
        // biome-ignore lint/suspicious/noExplicitAny: Electron event names are dynamic
        contents.removeListener(event as any, callback as any);
      }
    };
  }

  // ── Tab navigation ────────────────────────────────────────────

  goBack(tabId: TabId): void {
    this.views.get(tabId)?.webContents.goBack();
  }

  goForward(tabId: TabId): void {
    this.views.get(tabId)?.webContents.goForward();
  }

  reload(tabId: TabId): void {
    this.views.get(tabId)?.webContents.reload();
  }

  canGoBack(tabId: TabId): boolean {
    return this.views.get(tabId)?.webContents.canGoBack() ?? false;
  }

  canGoForward(tabId: TabId): boolean {
    return this.views.get(tabId)?.webContents.canGoForward() ?? false;
  }

  getNavigationEntry(tabId: TabId, offset: number): { url: string; title: string } | undefined {
    const wc = this.views.get(tabId)?.webContents;
    if (!wc) return undefined;
    const history = wc.navigationHistory;
    const idx = history.getActiveIndex() + offset;
    if (idx < 0 || idx >= history.length()) return undefined;
    return history.getEntryAtIndex(idx);
  }

  // ── Zoom ──────────────────────────────────────────────────────

  setTabZoomLevel(tabId: TabId, level: number): void {
    this.views.get(tabId)?.webContents.setZoomLevel(level);
  }

  getTabZoomLevel(tabId: TabId): number {
    return this.views.get(tabId)?.webContents.getZoomLevel() ?? 0;
  }

  // ── DevTools ────────────────────────────────────────────────────

  openTabDevTools(tabId: TabId, mode: "right" | "bottom" | "undocked" | "detach" = "right"): void {
    this.views.get(tabId)?.webContents.openDevTools({ mode });
  }

  closeTabDevTools(tabId: TabId): void {
    const wc = this.views.get(tabId)?.webContents;
    if (!wc) return;
    wc.closeDevTools();
    wc.focus();
  }

  isTabDevToolsOpened(tabId: TabId): boolean {
    return this.views.get(tabId)?.webContents.isDevToolsOpened() ?? false;
  }

  toggleShellDevTools(windowId?: WindowId): void {
    const win = this.getWin(windowId);
    if (!win) return;
    if (win.webContents.isDevToolsOpened()) {
      win.webContents.closeDevTools();
    } else {
      win.webContents.openDevTools({ mode: "detach" });
    }
  }

  // ── Focus ──────────────────────────────────────────────────────

  focusShell(windowId?: WindowId): void {
    const win = this.getWin(windowId);
    if (win) win.webContents.focus();
  }

  // ── Keyboard shortcuts (via globalShortcut, toggled on focus/blur) ──

  private shortcutsActive = false;

  /** The browser window that shortcuts pressed in this window act on (see `shortcutWindow`). */
  private shortcutWindow(win: Electron.BaseWindow | null | undefined): BrowserWindow | undefined {
    return shortcutWindow<Electron.BaseWindow>(win, this.getWin(), [
      this.subTabWin,
      this.paletteWin,
      this.extensionPopup,
    ]) as BrowserWindow | undefined;
  }

  /** The window that shows these contents, as its own or in one of its views. */
  private windowShowing(contents: Electron.WebContents): BrowserWindow | undefined {
    return BrowserWindow.getAllWindows().find(
      (win) =>
        !win.isDestroyed() &&
        (win.webContents === contents ||
          win.contentView.children.some(
            (view) => (view as WebContentsView).webContents === contents,
          )),
    );
  }

  /** Keep browser shortcuts with the browser window while other windows have focus. */
  startShortcutRouting(): void {
    // The browser window has focus when it is created.
    this.activateShortcuts();
    routeShortcutsToFocus({
      app,
      focusedWindow: () => BrowserWindow.getFocusedWindow(),
      shortcutWindow: (win) => this.shortcutWindow(win),
      setShortcutsActive: (active) =>
        active ? this.activateShortcuts() : this.deactivateShortcuts(),
    });
  }

  /** Register all stored shortcuts as OS-level global shortcuts. */
  activateShortcuts(): void {
    if (this.shortcutsActive) return;
    for (const [accelerator, callback] of this.shortcuts) {
      try {
        const ok = globalShortcut.register(accelerator, callback);
        if (!ok) console.warn(`[shortcuts] Failed to register global shortcut: ${accelerator}`);
      } catch (err) {
        console.warn(`[shortcuts] Invalid accelerator: ${accelerator}`, err);
      }
    }
    this.shortcutsActive = true;
  }

  /** Unregister all OS-level global shortcuts. */
  deactivateShortcuts(): void {
    if (!this.shortcutsActive) return;
    for (const accelerator of this.shortcuts.keys()) {
      globalShortcut.unregister(accelerator);
    }
    this.shortcutsActive = false;
  }

  registerShortcut(accelerator: string, callback: () => void): void {
    if (process.env.NODE_ENV === "test") {
      // In tests, use local shortcuts so sendInputEvent triggers them via
      // before-input-event. globalShortcut doesn't fire for synthetic events
      // and conflicts between parallel Electron instances on the same display.
      this.registerLocalShortcut(accelerator, callback);
      return;
    }
    this.shortcuts.set(accelerator, callback);
    if (this.shortcutsActive) {
      globalShortcut.register(accelerator, callback);
    }
  }

  unregisterShortcut(accelerator: string): void {
    if (process.env.NODE_ENV === "test") {
      this.localShortcuts.delete(accelerator);
      this.rebuildLocalShortcutMenu();
      return;
    }
    this.shortcuts.delete(accelerator);
    if (this.shortcutsActive) {
      globalShortcut.unregister(accelerator);
    }
  }

  registerLocalShortcut(accelerator: string, callback: () => void): void {
    this.localShortcuts.set(accelerator, callback);
    this.rebuildLocalShortcutMenu();
  }

  registerWebsiteShortcut(accelerator: string, callback: () => boolean): () => void {
    const chord = commandChord(accelerator);
    if (!chord?.includes("+") || !/^(?:control|meta|alt)\+|\+(?:control|meta|alt)\+/.test(chord)) {
      throw new Error("Use a shortcut with Ctrl, Alt or Command and a key.");
    }
    const key = chord.split("+").at(-1) ?? "";
    if (
      !/^[a-z0-9 ,./;'[\]\\=-]$|^f(?:[1-9]|1\d|2[0-4])$|^(?:enter|escape|tab|up|down|left|right|home|end|pageup|pagedown|backspace|delete|insert)$/.test(
        key,
      )
    ) {
      throw new Error(
        "Use a letter, number, function key or standard navigation key for the shortcut.",
      );
    }
    const reserved = [...this.shortcuts.keys(), ...this.localShortcuts.keys()];
    if (reserved.some((key) => commandChord(key) === chord) || this.websiteShortcuts.has(chord)) {
      throw new Error("This keyboard shortcut is already in use.");
    }
    // Keep enabled extension commands intact as well as the browser's own shortcuts.
    for (const extension of this.getAllExtensions()) {
      const commands = extension.manifest.commands as
        | Record<string, import("./extension-commands").ExtensionCommand>
        | undefined;
      for (const details of Object.values(commands ?? {})) {
        const key = suggestedShortcut(details);
        if (key && commandChord(key) === chord)
          throw new Error("This keyboard shortcut is used by an extension.");
      }
    }
    this.websiteShortcuts.set(chord, callback);
    return () => {
      if (this.websiteShortcuts.get(chord) === callback) this.websiteShortcuts.delete(chord);
    };
  }

  /** Rebuild the app menu so local shortcuts also work as menu accelerators
   *  (needed for keys like F12 that can't be globalShortcut and whose
   *  before-input-event doesn't fire on devtools webContents). */
  private rebuildLocalShortcutMenu(): void {
    const template = Array.from(this.localShortcuts.entries())
      // Menu accelerators only support ASCII; non-ASCII keys (e.g. ½) still
      // work via before-input-event but can't be represented in the menu.
      .filter(([accelerator]) => /^[\x20-\x7e]+$/.test(accelerator))
      .map(([accelerator, click]) => ({
        label: accelerator,
        accelerator,
        click: () => {
          // On Windows, keys that a website popup or extension pop-out does not handle reach the
          // menu of the browser window that owns it. They belong to the popup (#115).
          const contents = webContents.getFocusedWebContents();
          const win = contents && this.windowShowing(contents);
          if (!win || this.shortcutWindow(win)) click();
        },
      }));
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  }

  hookWebContents(webContents: unknown): void {
    const wc = webContents as Electron.WebContents;
    // Follow the browser window's bounds from the start, so that a window key pressed in a sub-tab
    // can return it from a snap to the bounds it had before (#134).
    const owner = BrowserWindow.fromWebContents(wc);
    if (process.platform === "win32" && owner?.webContents === wc && !owner.getParentWindow())
      this.windowArranger(owner);
    const heldWebsiteKeys = new Set<string>();
    wc.on("before-input-event", (_event, input) => {
      const key = input.code || input.key.toLowerCase();
      this.forwardWindowArrowKey(input);
      if (input.type === "keyUp") {
        heldWebsiteKeys.delete(key);
        return;
      }
      if (input.type !== "keyDown") return;
      for (const [accelerator, cb] of this.localShortcuts) {
        if (this.matchesAccelerator(input, accelerator)) {
          _event.preventDefault();
          cb();
          return;
        }
      }
      if (this.extensionRuntime?.handleCommand(wc, input)) {
        _event.preventDefault();
        return;
      }
      const websiteAction = this.websiteShortcuts.get(inputChord(input) ?? "");
      if (input.isAutoRepeat) {
        // Only consume repeats of a press that actually matched this page.
        // A saved shortcut for a different domain must still reach the page.
        if (websiteAction && heldWebsiteKeys.has(key)) _event.preventDefault();
        return;
      }
      heldWebsiteKeys.delete(key);
      if (websiteAction?.()) {
        heldWebsiteKeys.add(key);
        _event.preventDefault();
        return;
      }
    });
  }

  /**
   * Windows ignores its window keys (Win+arrows) in the sub-tab window, which cannot be snapped,
   * maximized or minimized on its own. Like other keys pressed there, they act on the browser
   * window (#129, #134).
   */
  private forwardWindowArrowKey(input: Electron.Input): void {
    const overlay = this.subTabWin;
    if (!overlay || overlay.isDestroyed() || !overlay.isFocused()) return;
    const key = this.subTabWinArrows.input(input);
    if (!key) return;
    const win = this.shortcutWindow(overlay);
    if (!win || win.isDestroyed()) return;
    // Maximizing and restoring activate the browser window. Typing stays in the sub-tab page, and
    // the Windows key can stay held for another arrow.
    this.forwardingWindowArrow = true;
    try {
      const done = this.windowArranger(win).press(key);
      // Restoring the minimized browser window returns focus to the sub-tab page.
      if (done === "minimize") this.subTabWinArrows.reset();
      else if (done !== "none" && !overlay.isDestroyed()) overlay.focus();
    } finally {
      this.forwardingWindowArrow = false;
    }
  }

  private windowArranger(win: BrowserWindow): WindowArranger {
    let arranger = this.windowArrangers.get(win);
    if (!arranger) {
      arranger = new WindowArranger(win, screen);
      this.windowArrangers.set(win, arranger);
    }
    return arranger;
  }

  private matchesAccelerator(input: Electron.Input, accelerator: string): boolean {
    const parts = accelerator.split("+");
    let wantCtrl = false;
    let wantShift = false;
    let wantAlt = false;
    let wantMeta = false;
    let key = "";
    for (const part of parts) {
      const p = part.trim();
      const lower = p.toLowerCase();
      if (lower === "control" || lower === "ctrl" || lower === "commandorcontrol") {
        wantCtrl = true;
      } else if (lower === "shift") {
        wantShift = true;
      } else if (lower === "alt") {
        wantAlt = true;
      } else if (lower === "meta" || lower === "command" || lower === "super") {
        wantMeta = true;
      } else {
        key = p;
      }
    }
    return (
      input.key.toLowerCase() === key.toLowerCase() &&
      input.control === wantCtrl &&
      input.shift === wantShift &&
      input.alt === wantAlt &&
      input.meta === wantMeta
    );
  }

  // ── Tooltip overlay ────────────────────────────────────────────

  initTooltipOverlay(windowId: WindowId): void {
    const parent = this.getWin(windowId);
    if (!parent) return;

    this.tooltipWin = new BrowserWindow({
      parent,
      frame: false,
      transparent: true,
      focusable: false,
      skipTaskbar: true,
      resizable: false,
      show: false,
      hasShadow: false,
      webPreferences: { sandbox: true },
    });
    this.tooltipWin.setIgnoreMouseEvents(true);
    this.tooltipWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(TOOLTIP_HTML)}`);

    // Hide tooltip when parent moves/resizes (coordinates become stale)
    parent.on("move", () => this.hideTooltip());
    parent.on("resize", () => this.hideTooltip());
  }

  showTooltip(opts: { text: string; x: number; y: number; width: number; height: number }): void {
    const win = this.getWin();
    if (!win || win.isDestroyed() || !this.tooltipWin || this.tooltipWin.isDestroyed()) return;

    const cb = win.getContentBounds();

    this.tooltipWin.setBounds({
      x: Math.round(cb.x + opts.x),
      y: Math.round(cb.y + opts.y),
      width: Math.round(opts.width),
      height: Math.round(opts.height),
    });
    this.tooltipWin.webContents.executeJavaScript(
      `var t=document.getElementById('t');t.textContent=${JSON.stringify(opts.text)};t.className='';void t.offsetWidth;t.className='a';`,
    );
    this.tooltipWin.showInactive();
  }

  hideTooltip(): void {
    if (this.tooltipWin && !this.tooltipWin.isDestroyed() && this.tooltipWin.isVisible()) {
      this.tooltipWin.hide();
    }
  }

  // ── Context menu (native) ─────────────────────────────────────

  async showContextMenu(opts: {
    tabId?: TabId;
    items: ContextMenuItemData[];
    x: number;
    y: number;
  }): Promise<number> {
    const win = this.getWin();
    if (!win || win.isDestroyed()) return -1;

    this.hideTooltip();

    return new Promise<number>((resolve) => {
      let resolved = false;
      let nextIndex = 0;
      const actionTemplate = (item: ContextMenuItemData) => {
        const index = nextIndex++;
        return {
          label: item.label,
          enabled: !item.disabled,
          click: () => {
            resolved = true;
            resolve(index);
          },
        };
      };
      const template = opts.items.map((item) =>
        item.submenu
          ? {
              label: item.label,
              enabled: !item.disabled && item.submenu.length > 0,
              submenu: item.submenu.map(actionTemplate),
            }
          : actionTemplate(item),
      );

      const extensionItems = opts.tabId
        ? (this.extensionRuntime?.contextMenu(opts.tabId) ?? [])
        : [];
      const menu = Menu.buildFromTemplate([
        ...template,
        ...(extensionItems.length ? [{ type: "separator" as const }, ...extensionItems] : []),
      ]);
      menu.popup({
        window: win,
        x: Math.round(opts.x),
        y: Math.round(opts.y),
        callback: () => {
          if (!resolved) resolve(-1);
        },
      });
    });
  }

  // ── Sub-tab child window ─────────────────────────────────────

  private ensureSubTabWindow(): void {
    if (this.subTabWin && !this.subTabWin.isDestroyed()) return;
    if (process.env.NODE_ENV === "test" && process.env.CHIAROSCURO_AUTOMATION !== "1") return;

    const parent = this.getWin();
    if (!parent) return;

    this.subTabWin = new BrowserWindow({
      parent,
      frame: false,
      transparent: true,
      // Pages shown in it take keyboard focus, which needs an activatable window (#124).
      focusable: true,
      // It moves and minimizes with the browser window; it must not be minimized or maximized on its own.
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      resizable: false,
      show: false,
      hasShadow: false,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        preload: path.join(__dirname, "../preload/index.js"),
      },
    });
    const overlay = this.subTabWin;
    // Escape and browser shortcuts must work after clicking the backdrop or its buttons.
    this.hookWebContents(overlay.webContents);
    // Returning to the browser must give focus back to the sub-tab page, not the backdrop.
    this.contentFocus(overlay, true);
    overlay.on("focus", () => {
      // The window stays shown but transparent and click-through while no sub-tab is open.
      // If Windows activates it anyway, for example after another window closed, move on.
      if (!this.subTabWinContentBounds) {
        this.getWin()?.focus();
        return;
      }
      this.subTabWinHadFocus = true;
    });
    // Acting on Win+Up or Win+Down can activate the browser window for a moment. The keys
    // still held then, the Windows key and any arrows, stay part of the gesture.
    overlay.on("blur", () => {
      if (!this.forwardingWindowArrow) this.subTabWinArrows.reset();
    });
    // Alt+F4 closes the active window. In a sub-tab, it is meant for the browser window.
    overlay.on("close", (event) => {
      // A confirmed quit closes every window.
      if (this.subTabWinParentClosing || parent.isDestroyed() || this.quitConfirmation.settled)
        return;
      event.preventDefault();
      parent.close();
    });

    const html = buildSubTabWindowHtml();
    const tmpPath = path.join(app.getPath("temp"), `chiaroscuro-subtab-win-${process.pid}.html`);
    fs.writeFileSync(tmpPath, html, "utf-8");
    this.subTabWin.loadFile(tmpPath);

    // Pass through all events until the sub-tab is actually shown
    this.subTabWin.setIgnoreMouseEvents(true, { forward: true });

    this.subTabWinReady = false;
    this.subTabWin.webContents.once("did-finish-load", () => {
      this.subTabWinReady = true;
      // Pre-show while backdrop is transparent to trigger OS window-show anim now
      if (this.subTabWin && !this.subTabWin.isDestroyed()) {
        this.subTabWin.showInactive();
      }
    });

    if (!this.subTabWinParentListenersSet) {
      parent.on("move", () => this.syncSubTabWinBounds());
      parent.on("resize", () => this.syncSubTabWinBounds());
      // Windows moves a minimized window off-screen and does not report its return as a move.
      parent.on("restore", () => this.syncSubTabWinBounds());
      // The taskbar, Alt-Tab, restoring the minimized window, the app itself and other programs
      // can activate the browser window instead of the sub-tab window. Typing then still belongs
      // in the sub-tab page, wherever the pointer is (#131).
      const activation = this.subTabWinParentActivation;
      if (process.platform === "win32") {
        parent.hookWindowMessage(WM_ACTIVATE, (wParam) =>
          activation.activateMessage(wParam.readUInt16LE(0)),
        );
      }
      this.contentFocus(parent).onPress(() => activation.press());
      parent.on("blur", () => activation.blur());
      parent.on("focus", () =>
        activation.focus((clicked) => this.forwardFocusToSubTabWindow(parent, clicked)),
      );
      parent.on("close", () => {
        this.subTabWinParentClosing = true;
        // Closing the browser window can be cancelled.
        setImmediate(() => {
          this.subTabWinParentClosing = false;
        });
      });
      this.subTabWinParentListenersSet = true;
    }
  }

  private forwardFocusToSubTabWindow(parent: BrowserWindow, clicked: boolean): void {
    const overlay = this.subTabWin;
    if (!this.subTabWinHadFocus || !overlay || overlay.isDestroyed() || parent.isDestroyed())
      return;
    if (!parent.isFocused()) return;
    if (!this.subTabWinContentBounds) {
      this.subTabWinHadFocus = false;
      return;
    }
    // Minimizing hides the sub-tab window and activates the browser window on its way out.
    if (parent.isMinimized() || !overlay.isVisible()) return;
    // A click on the browser's own UI, such as its sidebar or toolbar, keeps the focus it gives.
    if (clicked) {
      this.subTabWinHadFocus = false;
      return;
    }
    overlay.focus();
  }

  private positionSubTabWin(contentBounds: Bounds): void {
    if (!this.subTabWin || this.subTabWin.isDestroyed()) return;
    const win = this.getWin();
    if (!win || win.isDestroyed()) return;

    this.subTabWinContentBounds = contentBounds;
    if (this.pageFullScreen.coversOverlay) return;
    const cb = win.getContentBounds();
    this.subTabWin.setBounds({
      x: Math.round(cb.x + contentBounds.x),
      y: Math.round(cb.y + contentBounds.y),
      width: Math.round(contentBounds.width),
      height: Math.round(contentBounds.height),
    });
  }

  async showSubTabWindow(
    contentBounds: Bounds,
    frameBounds: Bounds,
    parentTabId: string,
  ): Promise<{ originX: number; originY: number }> {
    const transition = ++this.subTabWindowTransition;
    this.ensureSubTabWindow();

    // Click origin relative to the sub-tab frame (for CSS transform-origin)
    const cursor = screen.getCursorScreenPoint();
    const win = this.getWin();
    const cb = win && !win.isDestroyed() ? win.getContentBounds() : { x: 0, y: 0 };
    const originX = cursor.x - cb.x - frameBounds.x;
    const originY = cursor.y - cb.y - frameBounds.y;
    const origin = { originX, originY };

    if (!this.subTabWin || this.subTabWin.isDestroyed()) return origin;

    // Enable event capture on the child window (backdrop clicks, buttons)
    this.subTabWin.setIgnoreMouseEvents(false);
    this.positionSubTabWin(contentBounds);

    // Frame position relative to child window
    const fx = frameBounds.x - contentBounds.x;
    const fy = frameBounds.y - contentBounds.y;
    const fw = frameBounds.width;
    const fh = frameBounds.height;

    try {
      await this.subTabWin.webContents.executeJavaScript(
        `setParentTabId(${JSON.stringify(parentTabId)})`,
      );
      if (transition !== this.subTabWindowTransition || this.subTabWin.isDestroyed()) return origin;
      await this.subTabWin.webContents.executeJavaScript(`enterAnimation(${fx},${fy},${fw},${fh})`);
    } catch {
      // window may be destroyed
    }

    return origin;
  }

  async hideSubTabWindow(): Promise<void> {
    const transition = ++this.subTabWindowTransition;
    if (!this.subTabWin || this.subTabWin.isDestroyed()) return;

    try {
      await this.subTabWin.webContents.executeJavaScript("exitAnimation()");
    } catch {
      // window may be destroyed
    }
    if (transition !== this.subTabWindowTransition || this.subTabWin.isDestroyed()) return;
    // Pass through all events so the main window is usable
    this.subTabWin.setIgnoreMouseEvents(true, { forward: true });
    this.subTabWinContentBounds = null;
  }

  returnFocusFromSubTabWindow(tabId?: TabId): void {
    const overlay = this.subTabWin;
    if (!overlay || overlay.isDestroyed() || !overlay.isFocused()) return;
    const win = this.getWin();
    if (!win || win.isDestroyed()) return;
    const view = tabId ? this.views.get(tabId) : undefined;
    if (view && !view.webContents.isDestroyed()) this.contentFocus(win).activate(view.webContents);
    else win.focus();
  }

  showSubTabWindowStatic(contentBounds: Bounds, frameBounds: Bounds, parentTabId: string): void {
    this.subTabWindowTransition++;
    this.ensureSubTabWindow();
    if (!this.subTabWin || this.subTabWin.isDestroyed()) return;

    this.subTabWin.setIgnoreMouseEvents(false);
    this.positionSubTabWin(contentBounds);

    const fx = frameBounds.x - contentBounds.x;
    const fy = frameBounds.y - contentBounds.y;

    this.subTabWin.webContents
      .executeJavaScript(`setParentTabId(${JSON.stringify(parentTabId)})`)
      .catch(() => {});
    this.subTabWin.webContents
      .executeJavaScript(`showStatic(${fx},${fy},${frameBounds.width},${frameBounds.height})`)
      .catch(() => {});
  }

  hideSubTabWindowInstant(): void {
    this.subTabWindowTransition++;
    if (!this.subTabWin || this.subTabWin.isDestroyed()) return;
    this.subTabWin.webContents.executeJavaScript("hide()").catch(() => {});
    this.subTabWin.setIgnoreMouseEvents(true, { forward: true });
    this.subTabWinContentBounds = null;
  }

  updateSubTabWindowBounds(contentBounds: Bounds, frameBounds: Bounds): void {
    if (!this.subTabWin || this.subTabWin.isDestroyed()) return;

    this.positionSubTabWin(contentBounds);

    const fx = frameBounds.x - contentBounds.x;
    const fy = frameBounds.y - contentBounds.y;
    this.subTabWin.webContents
      .executeJavaScript(`updateButtons(${fx},${fy},${frameBounds.width},${frameBounds.height})`)
      .catch(() => {});
  }

  attachTabToSubTabWindow(tabId: TabId, frameBounds: Bounds): void {
    const view = this.views.get(tabId);
    if (!view) return;
    this.tabBoundsAnimations.cancel(view);
    if (!this.subTabWin || this.subTabWin.isDestroyed()) return;
    if (this.pageFullScreen.holdBounds(view, frameBounds)) return;
    // A sub-tab opening from a full screen page takes over from it.
    this.pageFullScreen.exit();

    const mainWin = this.getWin();

    // Remove from main window if currently attached there
    if (mainWin && !mainWin.isDestroyed()) {
      try {
        mainWin.contentView.removeChildView(view);
      } catch {
        // may not be a child of main window
      }
    }

    const overlay = this.subTabWin;
    const added = !overlay.contentView.children.includes(view);
    const { width, height } = view.getBounds();
    const revealed = added || width === 0 || height === 0;
    // Add to child window (may already be there — addChildView is idempotent for existing children)
    try {
      overlay.contentView.addChildView(view);
    } catch {
      // already a child
    }
    const focus = this.contentFocus(overlay);
    focus.track(view.webContents);

    view.setBounds({
      x: Math.round(frameBounds.x),
      y: Math.round(frameBounds.y),
      width: Math.round(frameBounds.width),
      height: Math.round(frameBounds.height),
    });
    this.pageFullScreen.setBorderRadius(view, 8);

    // A newly opened sub-tab takes keyboard focus from the browser, and the sub-tab shown after
    // closing a nested one takes it from the closed page. Switching tabs does not move focus,
    // nor does anything take it from another application or the command palette.
    if (revealed && (overlay.isFocused() || (added && mainWin?.isFocused())))
      focus.activate(view.webContents);
  }

  detachTabFromSubTabWindow(tabId: TabId): void {
    const view = this.views.get(tabId);
    if (!view) return;
    this.tabBoundsAnimations.cancel(view);
    this.pageFullScreen.exit(view);

    // Remove from child window
    if (this.subTabWin && !this.subTabWin.isDestroyed()) {
      try {
        this.subTabWin.contentView.removeChildView(view);
      } catch {
        // may not be a child
      }
    }

    // Add back to main window
    const mainWin = this.getWin();
    if (mainWin && !mainWin.isDestroyed()) {
      mainWin.contentView.addChildView(view);
      // Hide until caller repositions
      view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    }
  }

  animateTabBounds(tabId: TabId, from: Bounds, to: Bounds, duration: number): Promise<void> {
    const view = this.views.get(tabId);
    if (!view) return Promise.resolve();
    this.pageFullScreen.exit(view);

    const reducedMotion = systemPreferences.getAnimationSettings().prefersReducedMotion;
    return this.tabBoundsAnimations.animate(view, from, to, reducedMotion ? 0 : duration);
  }

  private syncSubTabWinBounds(): void {
    if (!this.subTabWinContentBounds || this.pageFullScreen.coversOverlay) return;
    if (!this.subTabWin || this.subTabWin.isDestroyed()) return;
    const win = this.getWin();
    if (!win || win.isDestroyed() || win.isMinimized()) return;
    const cb = win.getContentBounds();
    const ab = this.subTabWinContentBounds;
    this.subTabWin.setBounds({
      x: Math.round(cb.x + ab.x),
      y: Math.round(cb.y + ab.y),
      width: Math.round(ab.width),
      height: Math.round(ab.height),
    });
  }

  // ── Command palette overlay ──────────────────────────────────

  initCommandPaletteOverlay(windowId: WindowId): void {
    const parent = this.getWin(windowId);
    if (!parent) return;
    if (this.paletteWin && !this.paletteWin.isDestroyed()) return;

    // In test mode (headless CI), defer palette creation to first show.
    // Creating child BrowserWindows at startup crashes under --ozone-platform=headless.
    if (process.env.NODE_ENV === "test") return;

    this.createPaletteWindow(parent);

    // Show immediately as click-through overlay to avoid OS show/hide animations.
    // Visibility is controlled purely via CSS (the .open class).
    this.paletteWin?.webContents.on("did-finish-load", () => {
      if (!this.paletteWin || this.paletteWin.isDestroyed()) return;
      const bounds = this.paletteBounds();
      if (bounds) this.paletteWin.setBounds(bounds);
      this.paletteWin.setIgnoreMouseEvents(true);
      this.paletteWin.showInactive();
    });

    // Follow parent resize/move (register once to avoid accumulation)
    if (!this.paletteParentListenersSet) {
      parent.on("resize", () => this.syncPaletteBounds());
      parent.on("move", () => this.syncPaletteBounds());
      this.paletteParentListenersSet = true;
    }
  }

  private createPaletteWindow(parent: BrowserWindow): void {
    this.paletteWin = new BrowserWindow({
      parent,
      frame: false,
      transparent: true,
      focusable: true,
      skipTaskbar: true,
      resizable: false,
      show: false,
      hasShadow: false,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        preload: path.join(__dirname, "../preload/index.js"),
      },
    });

    // Use PID-suffixed filename to avoid races when parallel workers write simultaneously
    const paletteTmpPath = path.join(
      app.getPath("temp"),
      `chiaroscuro-cmd-palette-${process.pid}.html`,
    );
    fs.writeFileSync(paletteTmpPath, COMMAND_PALETTE_HTML, "utf-8");
    this.paletteWin.loadFile(paletteTmpPath);
  }

  private paletteBounds(): Electron.Rectangle | null {
    const parent = this.getWin();
    if (!parent) return null;
    const b = parent.getContentBounds();
    // Shrink by 1px to counter Electron DPI-rounding overshoot
    return { x: b.x, y: b.y, width: b.width - 1, height: b.height - 1 };
  }

  private syncPaletteBounds(): void {
    if (!this.paletteWin || this.paletteWin.isDestroyed() || !this.paletteWin.isVisible()) return;
    const bounds = this.paletteBounds();
    if (!bounds) return;
    this.paletteWin.setBounds(bounds);
  }

  showCommandPalette(options?: { editUrl?: string }): void {
    const editUrl = options?.editUrl;
    // Lazy-create in test mode (deferred from initCommandPaletteOverlay)
    if (!this.paletteWin || this.paletteWin.isDestroyed()) {
      const parent = this.getWin();
      if (!parent) return;
      this.createPaletteWindow(parent);
      // Wait for HTML to load before interacting
      this.paletteWin?.webContents.on("did-finish-load", () => {
        this.revealPalette(editUrl);
      });
      return;
    }

    this.revealPalette(editUrl);
  }

  private revealPalette(editUrl?: string): void {
    if (!this.paletteWin || this.paletteWin.isDestroyed()) return;
    const bounds = this.paletteBounds();
    if (!bounds) return;
    this.paletteWin.setBounds(bounds);
    if (!this.paletteWin.isVisible()) this.paletteWin.showInactive();
    this.paletteWin.setIgnoreMouseEvents(false);
    // Apply buffered provider config before resetting the palette
    if (this.pendingPaletteJs) {
      this.paletteWin.webContents.executeJavaScript(this.pendingPaletteJs).catch(() => {});
      this.pendingPaletteJs = null;
    }
    this.paletteWin.webContents
      .executeJavaScript(`resetPalette(${JSON.stringify(editUrl ?? null)})`)
      .catch(() => {});
    this.paletteOverSubTab =
      !!this.subTabWin && !this.subTabWin.isDestroyed() && this.subTabWin.isFocused();
    this.paletteWin.focus();
  }

  hideCommandPalette(): void {
    if (!this.paletteWin || this.paletteWin.isDestroyed()) return;
    // Animate out via CSS, then disable interaction
    this.paletteWin.webContents
      .executeJavaScript("document.getElementById('backdrop').classList.remove('open')")
      .catch(() => {});
    this.paletteWin.setIgnoreMouseEvents(true);
    // Refocus the window the palette was opened from: the sub-tab, if it is still shown, or the browser.
    const subTab = this.paletteOverSubTab && this.subTabWinContentBounds ? this.subTabWin : null;
    this.paletteOverSubTab = false;
    if (subTab && !subTab.isDestroyed()) {
      subTab.focus();
      return;
    }
    const win = this.getWin();
    if (win && !win.isDestroyed()) win.focus();
  }

  async updateCommandPalette(js: string): Promise<unknown> {
    if (!this.paletteWin || this.paletteWin.isDestroyed()) {
      // Buffer for lazy-created palette (test mode)
      this.pendingPaletteJs = js;
      return;
    }
    return this.paletteWin.webContents.executeJavaScript(js);
  }

  // ── Downloads ──────────────────────────────────────────────────

  onDownload(callback: (download: PlatformDownload) => void): () => void {
    const handler = (_event: Electron.Event, item: Electron.DownloadItem) => {
      // Map original callbacks to wrapped versions that strip the Electron Event arg
      // biome-ignore lint/suspicious/noExplicitAny: Electron event callback types
      const cbMap = new Map<(...args: any[]) => void, (...args: any[]) => void>();

      const wrapped: PlatformDownload = {
        filename: item.getFilename(),
        url: item.getURL(),
        totalBytes: item.getTotalBytes(),
        setSavePath: (p) => item.setSavePath(p),
        cancel: () => item.cancel(),
        pause: () => item.pause(),
        resume: () => item.resume(),
        isPaused: () => item.isPaused(),
        getReceivedBytes: () => item.getReceivedBytes(),
        // biome-ignore lint/suspicious/noExplicitAny: Electron event overloads
        on: (event: string, cb: (...args: any[]) => void) => {
          // biome-ignore lint/suspicious/noExplicitAny: Electron event overloads
          const inner = (_e: any, ...rest: any[]) => cb(...rest);
          cbMap.set(cb, inner);
          // biome-ignore lint/suspicious/noExplicitAny: Electron event overloads
          item.on(event as any, inner as any);
        },
        // biome-ignore lint/suspicious/noExplicitAny: Electron event overloads
        removeListener: (event: string, cb: (...args: any[]) => void) => {
          const inner = cbMap.get(cb) ?? cb;
          cbMap.delete(cb);
          // biome-ignore lint/suspicious/noExplicitAny: Electron event overloads
          item.removeListener(event as any, inner as any);
        },
      };
      callback(wrapped);
    };

    // Register on all sessions (default + any already-created by tabs) and
    // future sessions so downloads from WebContentsView tabs are always caught.
    const registered = new Set<Electron.Session>();
    const addSession = (ses: Electron.Session) => {
      if (registered.has(ses)) return;
      registered.add(ses);
      ses.on("will-download", handler);
    };
    addSession(session.defaultSession);
    for (const wc of webContents.getAllWebContents()) {
      addSession(wc.session);
    }
    const onWcCreated = (_event: Electron.Event, wc: Electron.WebContents) =>
      addSession(wc.session);
    app.on("web-contents-created", onWcCreated);

    return () => {
      app.removeListener("web-contents-created", onWcCreated);
      for (const ses of registered) {
        ses.removeListener("will-download", handler);
      }
    };
  }

  getDesktopPath(): string {
    return app.getPath("desktop");
  }

  // ── Find in page ───────────────────────────────────────────────

  findInPage(
    tabId: TabId,
    text: string,
    options?: { forward?: boolean; findNext?: boolean },
  ): void {
    const view = this.views.get(tabId);
    if (!view || view.webContents.isDestroyed()) return;
    view.webContents.findInPage(text, {
      forward: options?.forward ?? true,
      findNext: options?.findNext ?? false,
    });
  }

  stopFindInPage(tabId: TabId): void {
    const view = this.views.get(tabId);
    if (!view || view.webContents.isDestroyed()) return;
    view.webContents.stopFindInPage("clearSelection");
  }

  // ── CSS injection ───────────────────────────────────────────────

  async captureTabScreenshot(tabId: TabId): Promise<string> {
    const view = this.views.get(tabId);
    if (!view || view.webContents.isDestroyed()) throw new Error("The target page closed.");
    return capturePageScreenshot(view.webContents);
  }

  async insertCSS(tabId: TabId, css: string): Promise<string> {
    const view = this.views.get(tabId);
    if (!view) throw new Error(`No view for tab ${tabId}`);
    return insertTabCss(view.webContents, css);
  }

  async removeInsertedCSS(tabId: TabId, key: string): Promise<void> {
    const view = this.views.get(tabId);
    if (!view) return;
    await removeTabCss(view.webContents, key);
  }

  // ── Dialogs ───────────────────────────────────────────────────
  async showOpenDialog(options: { title?: string; properties?: string[] }): Promise<string[]> {
    const win = this.getWin();
    if (!win) return [];
    const result = await dialog.showOpenDialog(win, {
      title: options.title,
      properties: (options.properties ?? [
        "openDirectory",
      ]) as Electron.OpenDialogOptions["properties"],
    });
    return result.canceled ? [] : result.filePaths;
  }

  // ── Network ─────────────────────────────────────────────────────

  async fetchBytes(url: string): Promise<Uint8Array> {
    // All browser tabs use defaultSession; it survives source-tab closure and restarts.
    const response = await session.defaultSession.fetch(url, { credentials: "include" });
    if (!response.ok) throw new Error(`Failed to fetch document: ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  }

  async fetchAsDataUrl(url: string): Promise<string | undefined> {
    try {
      const res = await net.fetch(url);
      if (!res.ok) return undefined;
      const buf = Buffer.from(await res.arrayBuffer());
      const contentType = res.headers.get("content-type") || "image/x-icon";
      return `data:${contentType};base64,${buf.toString("base64")}`;
    } catch {
      return undefined;
    }
  }

  // ── Protocol navigation ─────────────────────────────────────────

  onWindowOpen(
    callback: (
      url: string,
      sourceTabId: TabId,
      disposition: string,
    ) => WindowOpenTarget | undefined,
  ): () => void {
    this.windowOpenCallback = callback;
    return () => {
      if (this.windowOpenCallback === callback) {
        this.windowOpenCallback = undefined;
      }
    };
  }

  onNavigationBlock(
    callback: (
      tabId: TabId,
      targetUrl: string,
      currentUrl: string,
      type: "navigate" | "redirect" | "frame-navigate" | "new-tab" | "new-window",
    ) => boolean,
  ): () => void {
    this.navigationBlockCallback = callback;
    return () => {
      if (this.navigationBlockCallback === callback) {
        this.navigationBlockCallback = undefined;
      }
    };
  }

  onProtocolRequest(callback: (url: string, origin: string) => void): () => void {
    this.protocolRequestCallback = callback;
    return () => {
      if (this.protocolRequestCallback === callback) {
        this.protocolRequestCallback = undefined;
      }
    };
  }

  // ── Shell / clipboard ───────────────────────────────────────────

  async openExternal(url: string): Promise<void> {
    if (!isAllowedExternalUrl(url)) return;
    await shell.openExternal(url);
  }

  async openExternalApproved(url: string): Promise<void> {
    await shell.openExternal(url);
  }

  async openPath(filePath: string): Promise<void> {
    const errorMessage = await shell.openPath(filePath);
    if (errorMessage) {
      throw new Error(`Failed to open path "${filePath}": ${errorMessage}`);
    }
  }

  async readClipboard(): Promise<string> {
    return clipboard.readText();
  }

  async writeClipboard(text: string): Promise<void> {
    await clipboard.writeText(text);
  }

  // ── Tab content actions ──────────────────────────────────────

  copyImageAt(tabId: TabId, x: number, y: number): void {
    const view = this.views.get(tabId);
    if (!view) return;
    view.webContents.copyImageAt(x, y);
  }

  downloadUrl(tabId: TabId, url: string): void {
    const view = this.views.get(tabId);
    if (!view) return;
    view.webContents.downloadURL(url);
  }

  async executeJavaScript(tabId: TabId, code: string, userGesture?: boolean): Promise<unknown> {
    const view = this.views.get(tabId);
    if (!view) return undefined;
    return view.webContents.executeJavaScript(code, userGesture);
  }

  async executeWebsiteScript(
    tabId: TabId,
    options: { source: string; expectedUrl: string; userGesture: boolean },
  ): Promise<{ clipboard?: string }> {
    return runWebsiteScript(this.views.get(tabId)?.webContents, options);
  }

  // ── Permissions ────────────────────────────────────────────────

  private findTabIdByWebContents(wc: Electron.WebContents): TabId | undefined {
    for (const [tabId, view] of this.views) {
      if (view.webContents === wc || view.webContents.id === wc.id) {
        return tabId;
      }
    }
    return undefined;
  }

  private prepareSession(ses: Electron.Session): void {
    if (this.sessionsWithHandlers.has(ses)) return;
    // Present a consistent standard Chrome identity from the very first tab onward.
    const chromeIdentity = (ua: string) =>
      ua.replace(/ Electron\/\S+/g, "").replace(/ \S+\/\S+(?= Chrome\/)/g, "");
    // Renderer-created window.open contents use the app fallback instead of the session UA.
    app.userAgentFallback = chromeIdentity(app.userAgentFallback);
    ses.setUserAgent(chromeIdentity(ses.getUserAgent()));
    this.installPermissionHandlers(ses);
    this.installDevicePermissionHandlers(ses);
    this.pdfResponses.observe(ses);
    this.sessionsWithHandlers.add(ses);
    this.sessionDiagnostics?.observe(ses);
  }

  private installPermissionHandlers(ses: Electron.Session): void {
    ses.setPermissionRequestHandler((wc, permission, callback, details) => {
      if (!this.permissionRequestHandler) {
        callback(false);
        return;
      }
      const tabId = this.findTabIdByWebContents(wc);
      if (!tabId) {
        callback(false);
        return;
      }
      const d = details as {
        requestingUrl?: string;
        isMainFrame?: boolean;
        mediaTypes?: string[];
      };
      const requestingUrl = d.requestingUrl ?? wc.getURL();
      const isMainFrame = d.isMainFrame ?? true;
      const mediaTypes = d.mediaTypes;
      this.permissionRequestHandler(tabId, permission, {
        requestingUrl,
        isMainFrame,
        mediaTypes,
      })
        .then((allowed) => callback(allowed))
        .catch(() => callback(false));
    });

    ses.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
      return checkPermission(
        wc,
        permission,
        requestingOrigin,
        details,
        (contents) => this.findTabIdByWebContents(contents),
        this.permissionCheckHandler,
      );
    });
  }

  private installDevicePermissionHandlers(ses: Electron.Session): void {
    // Device permission check — allows access to previously-selected devices
    ses.setDevicePermissionHandler((details) => {
      const origin = (details as { origin?: string }).origin;
      if (!origin) return false;
      const granted = this.grantedDevices.get(origin);
      if (!granted) return false;
      const deviceType = (details as { deviceType?: string }).deviceType;
      return (
        !!deviceType &&
        this.permissionCheckHandler?.(null, deviceType, origin, {}) === true &&
        granted.some(
          (g) =>
            g.deviceType === deviceType &&
            matchesGrantedDevice(deviceType, g.device, details.device),
        )
      );
    });

    // Device selection events — show native picker dialogs
    const handleDeviceSelection = (
      type: string,
      listKey: string,
      ev: Electron.Event,
      details: Record<string, unknown>,
      callback: (id: string) => void,
    ) => {
      ev.preventDefault();
      const devices = (details[listKey] ?? []) as Array<Record<string, unknown>>;
      const origin = ((details.frame as { origin?: string })?.origin ??
        (details.frame as { url?: string })?.url) as string | undefined;

      if (!devices.length || !origin) {
        callback("");
        return;
      }

      this.showDeviceSelectionPrompt(origin, type, devices)
        .then((selectedId) => {
          if (selectedId) {
            const list = this.grantedDevices.get(origin) ?? [];
            const device = devices.find(
              (d) => d.deviceId === selectedId || d.portId === selectedId,
            );
            list.push({ deviceType: type, device });
            this.grantedDevices.set(origin, list);
            this.deviceSelectedCallback?.(type, origin);
          }
          callback(
            selectedId && this.permissionCheckHandler?.(null, type, origin, {}) === true
              ? selectedId
              : "",
          );
        })
        .catch(() => callback(""));
    };

    // biome-ignore lint/suspicious/noExplicitAny: Electron session device events have varying signatures
    const s = ses as any;
    s.on(
      "select-usb-device",
      (ev: Electron.Event, d: Record<string, unknown>, cb: (id: string) => void) =>
        handleDeviceSelection("usb", "deviceList", ev, d, cb),
    );
    s.on(
      "select-hid-device",
      (ev: Electron.Event, d: Record<string, unknown>, cb: (id: string) => void) =>
        handleDeviceSelection("hid", "deviceList", ev, d, cb),
    );
    s.on(
      "select-serial-port",
      (ev: Electron.Event, d: Record<string, unknown>, cb: (id: string) => void) =>
        handleDeviceSelection("serial", "portList", ev, d, cb),
    );
    s.on(
      "select-bluetooth-device",
      (ev: Electron.Event, d: Record<string, unknown>, cb: (id: string) => void) =>
        handleDeviceSelection("bluetooth", "deviceList", ev, d, cb),
    );
  }

  private async showDeviceSelectionPrompt(
    origin: string,
    deviceType: string,
    devices: Array<Record<string, unknown>>,
  ): Promise<string | null> {
    let domain: string;
    try {
      domain = new URL(origin).hostname;
    } catch {
      domain = origin;
    }

    const typeLabels: Record<string, string> = {
      usb: "USB device",
      hid: "HID device",
      serial: "serial port",
      bluetooth: "Bluetooth device",
    };
    const typeLabel = typeLabels[deviceType] ?? "device";

    // Build button labels from device names
    const labels = devices.map((d, i) => {
      const name =
        (d.productName as string) ??
        (d.deviceName as string) ??
        (d.displayName as string) ??
        `${typeLabel} ${i + 1}`;
      return name;
    });

    const opts: Electron.MessageBoxOptions = {
      type: "question",
      title: `Select ${typeLabel}`,
      message: `${domain} wants to connect to a ${typeLabel}`,
      buttons: ["Cancel", ...labels],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    };

    const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed());
    const result = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);

    if (result.response === 0) return null; // Cancel
    const selected = devices[result.response - 1];
    return ((selected?.deviceId ?? selected?.portId) as string) ?? null;
  }

  onPermissionRequest(
    handler: (
      tabId: TabId,
      permission: string,
      details: { requestingUrl: string; isMainFrame: boolean; mediaTypes?: string[] },
    ) => Promise<boolean>,
  ): void {
    this.permissionRequestHandler = handler;
  }

  onPermissionCheck(
    handler: (
      tabId: TabId | null,
      permission: string,
      requestingOrigin: string,
      details: { mediaType?: string },
    ) => boolean,
  ): void {
    this.permissionCheckHandler = handler;
  }

  onDeviceSelected(callback: (deviceType: string, origin: string) => void): void {
    this.deviceSelectedCallback = callback;
  }

  clearDevicePermissions(origin: string, deviceType?: string): void {
    // origin is a domain name — match against stored origins
    for (const [storedOrigin, devices] of this.grantedDevices) {
      let matchesDomain = false;
      try {
        matchesDomain = new URL(storedOrigin).hostname === origin;
      } catch {
        matchesDomain = storedOrigin === origin;
      }
      if (!matchesDomain) continue;

      if (deviceType) {
        const filtered = devices.filter((d) => d.deviceType !== deviceType);
        if (filtered.length === 0) this.grantedDevices.delete(storedOrigin);
        else this.grantedDevices.set(storedOrigin, filtered);
      } else {
        this.grantedDevices.delete(storedOrigin);
      }
    }
  }

  async showPermissionPrompt(domain: string, permissionLabel: string): Promise<boolean> {
    const opts: Electron.MessageBoxOptions = {
      type: "question",
      title: "Permission Request",
      message: `${domain} wants to access ${permissionLabel}`,
      buttons: ["Deny", "Allow"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    };
    const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed());
    const result = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
    return result.response === 1;
  }

  async showProtocolPrompt(
    origin: string,
    url: string,
    canRemember: boolean,
  ): Promise<ProtocolPromptAnswer> {
    const answers: ProtocolPromptAnswer[] = canRemember
      ? ["once", "always", "deny"]
      : ["once", "deny"];
    const labels = { once: "Allow once", always: "Always allow", deny: "Deny" };
    const deny = answers.indexOf("deny");
    const site = origin && origin !== "null" ? origin : "This page";
    const link =
      url.length > MAX_PROMPT_URL_LENGTH ? `${url.slice(0, MAX_PROMPT_URL_LENGTH)}…` : url;
    const win = this.getWin() ?? BrowserWindow.getAllWindows().find((w) => !w.isDestroyed());
    // Closing the window cancels the box, so a later request can ask again.
    const closed = new AbortController();
    const cancel = () => closed.abort();
    win?.once("closed", cancel);
    const opts: Electron.MessageBoxOptions = {
      type: "question",
      title: "Open external application",
      message: "Open external application?",
      detail: `${site} wants to open this link in another application:\n\n${link}`,
      buttons: answers.map((answer) => labels[answer]),
      defaultId: deny,
      cancelId: deny,
      noLink: true,
      signal: closed.signal,
    };
    try {
      const result = win
        ? await dialog.showMessageBox(win, opts)
        : await dialog.showMessageBox(opts);
      return answers[result.response] ?? "deny";
    } finally {
      win?.off("closed", cancel);
    }
  }

  // ── Chrome extensions ─────────────────────────────────────────

  private get extensions() {
    return session.defaultSession.extensions;
  }

  async clearExtensionCodeCache(extensionPath: string): Promise<void> {
    const manifest = JSON.parse(fs.readFileSync(path.join(extensionPath, "manifest.json"), "utf8"));
    const id = unpackedExtensionId(extensionPath, manifest.key);
    // A persisted MV3 registration can otherwise run the previous package's script
    // against the new files. Leave native vault storage, IndexedDB and cookies intact.
    await session.defaultSession.clearStorageData({
      origin: `chrome-extension://${id}`,
      storages: ["serviceworkers", "cachestorage"],
    });
  }

  async loadExtension(extensionPath: string) {
    migrateExtensionBootstrap(extensionPath);
    // Do this before extension workers can enumerate tabs. Deferring native
    // views must not change chrome.tabs IDs or hide restored tabs from extensions.
    for (const tabId of this.pendingTabs.keys()) this.materializeTab(tabId);
    const ext = await this.extensions.loadExtension(extensionPath);
    return {
      id: ext.id,
      name: ext.name,
      version: ext.version,
      path: ext.path,
      manifest: (ext.manifest ?? {}) as Record<string, unknown>,
    };
  }

  removeExtension(extensionId: string): void {
    if (
      this.extensionPopup &&
      !this.extensionPopup.isDestroyed() &&
      this.extensionPopup.webContents.getURL().startsWith(`chrome-extension://${extensionId}/`)
    ) {
      this.extensionPopup.close();
      this.extensionPopup = null;
    }
    this.extensions.removeExtension(extensionId);
  }

  getAllExtensions() {
    return this.extensions.getAllExtensions().map((ext) => ({
      id: ext.id,
      name: ext.name,
      version: ext.version,
      path: ext.path,
      manifest: (ext.manifest ?? {}) as Record<string, unknown>,
    }));
  }

  // ── Extension API bridge ────────────────────────────────────

  private extensionPopup: BrowserWindow | null = null;
  private extensionRuntime: ExtensionRuntime | undefined;

  setupExtensionBridge(actions: ExtensionTabActions): void {
    this.extensionRuntime = new ExtensionRuntime(actions, () => this.getWin(), {
      reserved: () => [...this.shortcuts.keys(), ...this.localShortcuts.keys()],
      openPopup: (id, popup) => this.openExtensionPopup(id, popup),
    });
  }

  setExtensionActiveTab(tabId: TabId | undefined): void {
    this.extensionRuntime?.selectTab(tabId);
  }

  // ── Extension popup window ─────────────────────────────────

  openExtensionPopup(extensionId: string, popupRelativePath: string): void {
    // Close existing popup
    if (this.extensionPopup && !this.extensionPopup.isDestroyed()) {
      this.extensionPopup.close();
      this.extensionPopup = null;
    }

    const parent = this.getWin();
    if (!parent) return;

    const ext = session.defaultSession.extensions.getExtension(extensionId);
    if (!ext) return;

    const popupFile = path.join(ext.path, popupRelativePath);
    if (!fs.existsSync(popupFile)) return;

    // Handlers act on this popup only: a replaced popup's late blur or close must not reach its successor.
    const popup = new BrowserWindow({
      parent,
      width: 400,
      height: 600,
      frame: false,
      resizable: false,
      movable: false,
      show: false,
      skipTaskbar: true,
      webPreferences: {
        session: session.defaultSession,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        enablePreferredSizeMode: true,
      },
    });
    this.extensionPopup = popup;

    this.extensionRuntime?.registerPopup(popup.webContents);

    // Position at top-right of parent, below title bar
    const parentBounds = parent.getBounds();
    popup.setBounds({
      x: parentBounds.x + parentBounds.width - 400 - 8,
      y: parentBounds.y + 40,
      width: 400,
      height: 600,
    });

    // Auto-size based on content
    // biome-ignore lint/suspicious/noExplicitAny: preferred-size-changed is not in Electron's TS defs
    (popup.webContents as any).on(
      "preferred-size-changed",
      (_event: unknown, size: { width: number; height: number }) => {
        if (popup.isDestroyed()) return;
        const w = Math.min(800, Math.max(100, size.width));
        const h = Math.min(600, Math.max(100, size.height));
        popup.setContentSize(w, h);
        // Re-position to keep right-aligned
        const pb = parent.getBounds();
        popup.setBounds({
          x: pb.x + pb.width - w - 8,
          y: pb.y + 40,
          width: w,
          height: h,
        });
      },
    );

    // Preserve the extension origin and Electron runtime/storage/content-script APIs.
    const popupUrl = `chrome-extension://${extensionId}/${popupRelativePath.replace(/^\//, "")}`;
    popup.loadURL(popupUrl);

    popup.webContents.once("did-finish-load", () => {
      // A popup replaced while it was loading must not show and take focus from its successor.
      if (popup.isDestroyed() || this.extensionPopup !== popup) return;
      popup.show();
      popup.focus();
      closePopupOnBlur(popup, parent, () => BrowserWindow.getFocusedWindow());
    });

    popup.on("closed", () => {
      if (this.extensionPopup === popup) this.extensionPopup = null;
    });
  }

  getUserDataPath(): string {
    return app.getPath("userData");
  }
}
