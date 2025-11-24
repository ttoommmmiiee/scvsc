// scService.js
const vscode = require('vscode');
const { flashHighlight, stringifyError, getDefaultSCLangExecutable } = require('./util');
const Lang = require('supercolliderjs').lang.default;

/**
 * Simple SCLang service for VS Code
 *
 * Exports a small API used by the extension:
 * - initStatusBar
 * - startSCLang
 * - stopSCLang
 * - rebootSCLang
 * - toggleSCLang
 * - bootSCSynth
 * - evaluate
 * - hush
 */

// ---------- Singletons / UI ----------
const postWindow = vscode.window.createOutputChannel('scvsc postWindow');
const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 2);

const SCLANG_STATUS_BAR = 'sclang';
const SCLANG_STATUS_BAR_OFF = `${SCLANG_STATUS_BAR} ⭕`;
const SCLANG_STATUS_BAR_ON = `${SCLANG_STATUS_BAR} 🟢`;

statusBar.text = SCLANG_STATUS_BAR_OFF;
statusBar.command = 'supercollider.toggleSCLang';
statusBar.tooltip = 'Click to boot or quit the SuperCollider interpreter.';

// ---------- Internal state ----------
let lang = null;

// ---------- Helpers ----------
function safeEditor() {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    postWindow.appendLine('No active editor.');
  }
  return editor;
}

function showError(err) {
  const s = typeof err === 'string' ? err : stringifyError(err);
  postWindow.appendLine(s);
  console.error(err);
}

function ensureStatusBarOn() {
  statusBar.text = SCLANG_STATUS_BAR_ON;
  statusBar.show();
}

function ensureStatusBarOff() {
  statusBar.text = SCLANG_STATUS_BAR_OFF;
  statusBar.show();
}

// ---------- Public functions ----------
async function initStatusBar() {
  statusBar.show();
}

// Start sclang and wire stdout/stderr to the output channel
async function startSCLang() {
  if (lang) {
    postWindow.appendLine('There is already an instance of sclang running.');
    ensureStatusBarOn();
    return;
  }

  const configuration = vscode.workspace.getConfiguration();
  const scLangPath = configuration.get('supercollider.sclang.cmd');
  const confFile = configuration.get('supercollider.sclang.sclang_conf');

  try {
    lang = new Lang({
      sclang: scLangPath || getDefaultSCLangExecutable(),
      sclang_conf: confFile || undefined,
      failIfSclangConfIsMissing: !!confFile,
    });

    // stdout handler
    lang.on('stdout', (message) => {
      // preserve formatting; ignore empty newlines
      if (message === '\n') return;
      postWindow.append(message);
    });

    // stderr handler
    lang.on('stderr', (message) => {
      // show stderr but keep original formatting
      postWindow.append(message);
    });

    postWindow.show(true);

    await lang.boot();

    postWindow.appendLine('SCVSC: sclang is ready');
    ensureStatusBarOn();
  } catch (err) {
    lang = null;
    showError(err);
  }
}

async function stopSCLang() {
  if (!lang) {
    postWindow.appendLine('sclang is not running.');
    ensureStatusBarOff();
    return;
  }

  try {
    // Best-effort kill; Server.killAll is a SuperCollider call string (no parens)
    try {
      await lang.interpret('Server.killAll', null, true, false);
    } catch (e) {
      // ignore interpret errors while killing
      postWindow.appendLine('Warning: error while killing server.');
    }

    await lang.quit();
    lang = null;
    postWindow.appendLine('SCVSC: sclang stopped');
    ensureStatusBarOff();
  } catch (err) {
    showError(err);
  }
}

async function rebootSCLang() {
  if (!lang) {
    postWindow.appendLine('sclang is not running — booting a new instance.');
    return startSCLang();
  }

  try {
    await lang.quit();
    await lang.boot();
    postWindow.appendLine('SCVSC: sclang rebooted');
    ensureStatusBarOn();
  } catch (err) {
    lang = null;
    showError(err);
  }
}

async function toggleSCLang() {
  if (!lang) {
    await startSCLang();
  } else {
    await stopSCLang();
  }
}

async function bootSCSynth() {
  if (!lang) {
    postWindow.appendLine('sclang not started, cannot boot scsynth using s.boot.');
    return;
  }
  try {
    // s.boot returns information; third arg true = withTimeout, fourth arg = postErrors (as in existing usage)
    const result = await lang.interpret('s.boot', null, true, false);
    postWindow.appendLine(String(result).trim());
  } catch (err) {
    showError(err);
  }
}

// Evaluate current selection OR the enclosing parenthesis block (bracket logic)
async function evaluate() {
  if (!lang) {
    postWindow.appendLine('sclang not started, cannot evaluate.');
    return;
  }

  const editor = safeEditor();
  if (!editor) return;

  const document = editor.document;
  const selection = editor.selection;

  // If there's an explicit selection -> evaluate it
  if (selection && !selection.isEmpty) {
    const selectionRange = new vscode.Range(
      selection.start.line,
      selection.start.character,
      selection.end.line,
      selection.end.character
    );

    const code = document.getText(selectionRange);
    try {
      const result = await lang.interpret(code, null, true, true); // using 4 args
      postWindow.appendLine(String(result).trim());
      flashHighlight(editor, selectionRange);
    } catch (err) {
      showError(err);
    }
    return;
  }

  // ----- No selection: find enclosing parentheses block -----
  // Ensure hyperScopes extension exists and is activated
  const hyperScopesExt = vscode.extensions.getExtension('draivin.hscopes');
  if (!hyperScopesExt) {
    postWindow.appendLine('HyperScopes extension not installed; cannot perform bracket-based evaluation.');
    return;
  }

  let hyperScopes;
  try {
    hyperScopes = await hyperScopesExt.activate();
  } catch (err) {
    postWindow.appendLine('Failed to activate HyperScopes extension; cannot perform bracket-based evaluation.');
    console.error(err);
    return;
  }

  // Scan file and collect ranges where top-level parentheses-enclosed blocks start & end
  const ranges = []; // will hold [startLine, endLine]
  let brackets = 0;

  const lineCount = document.lineCount;
  for (let i = 0; i < lineCount; i++) {
    const { text } = document.lineAt(i);
    for (let j = 0; j < text.length; j++) {
      const char = text.charAt(j);

      // Try to get scopes for this position; if hyperScopes fails to provide them, assume not in comment/string
      let scopes = [];
      try {
        const scopeInfo = hyperScopes.getScopeAt(document, new vscode.Position(i, j));
        scopes = scopeInfo && scopeInfo.scopes ? scopeInfo.scopes : [];
      } catch (e) {
        // If hyperScopes throws, we continue with empty scopes (safe fallback)
      }

      const lastScope = scopes.length ? scopes[scopes.length - 1] : undefined;

      // Skip characters inside comments, strings, symbol names, escape sequences
      if (lastScope && (lastScope.startsWith('comment.') ||
                        lastScope === 'string.quoted.double.supercollider' ||
                        lastScope === 'entity.name.symbol.supercollider' ||
                        lastScope === 'constant.character.escape.supercollider')) {
        continue;
      }

      // Track parentheses at top nesting level (brackets increments allow nested parentheses)
      if (char === '(') {
        if (brackets === 0) {
          // start a new range with the current line
          ranges.push([i]);
        }
        brackets++;
      } else if (char === ')') {
        brackets = Math.max(0, brackets - 1);
        if (brackets === 0) {
          // close the most recent range
          const lastRange = ranges[ranges.length - 1];
          if (lastRange && lastRange.length === 1) {
            lastRange.push(i);
          }
        }
      }
    }
  }

  // Find the range that contains the current cursor line
  const position = editor.selection.active;
  const rangePair = ranges.find(([start, end]) => start <= position.line && position.line <= end);

  if (!rangePair) {
    postWindow.appendLine('No enclosing parentheses block found.');
    return;
  }

  const [startLine, endLine] = rangePair;
  const endLineLength = document.lineAt(endLine).text.length;
  // Expand selection from start of startLine to end of endLine
  const selectionRange = new vscode.Range(startLine, 0, endLine, endLineLength);
  const code = document.getText(selectionRange);

  try {
    // Use 4 args only: (code, fileName=null, withTimeout=true, postErrors=true)
    const result = await lang.interpret(code, null, true, true);
    postWindow.appendLine(String(result).trim());
    flashHighlight(editor, selectionRange);
  } catch (err) {
    showError(err);
  }
}

async function hush() {
  if (!lang) {
    postWindow.appendLine('sclang not started, cannot hush.');
    return;
  }
  try {
    const result = await lang.interpret('CmdPeriod.run', null, true, false);
    postWindow.appendLine(String(result).trim());
  } catch (err) {
    showError(err);
  }
}

// ---------- Exported API ----------
module.exports = {
  initStatusBar,
  startSCLang,
  stopSCLang,
  rebootSCLang,
  toggleSCLang,
  bootSCSynth,
  evaluate,
  hush,
};
