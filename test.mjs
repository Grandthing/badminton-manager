import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { performance } from 'node:perf_hooks';

const HTML_PATH = path.resolve(process.cwd(), 'index.html');
const HTML = fs.readFileSync(HTML_PATH, 'utf8');

function extractScript(html) {
  const m = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/);
  if (!m) throw new Error('Could not find inline <script> in index.html');
  return m[1];
}

const SCRIPT_CODE = extractScript(HTML);

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Minimal DOM & Browser harness for running index.html script in Node without external dependencies
function createHarness({ initialStorage = {}, confirmResult = true, seed, clockStart, clockStep = 1000 } = {}) {
  const storage = new Map(Object.entries(initialStorage));
  const elements = new Map();
  const windowListeners = new Map();
  const docListeners = new Map();
  const toasts = [];
  const confirms = [];
  const revokedUrls = [];

  class FakeElement {
    constructor(tag = 'div', id = '') {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.className = '';
      this.dataset = {};
      this.style = { cssText: '' };
      this.children = [];
      this.options = [];
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.hidden = false;
      this.open = false;
      this._innerHTML = '';
      this._textContent = '';
      this._attrs = {};
      this._listeners = new Map();
      this.classList = {
        _set: new Set(),
        add(...cs) { cs.forEach(c => this._set.add(c)); },
        remove(...cs) { cs.forEach(c => this._set.delete(c)); },
        toggle(c, force) {
          if (force === undefined) {
            if (this._set.has(c)) this._set.delete(c); else this._set.add(c);
          } else if (force) this._set.add(c); else this._set.delete(c);
        },
        contains(c) { return this._set.has(c); }
      };
    }
    get innerHTML() { return this._innerHTML; }
    set innerHTML(v) {
      this._innerHTML = String(v);
      this.children = [];
      if (this.tagName === 'SELECT') {
        this.options = [];
        const re = /<option\b([^>]*)value="([^"]*)"([^>]*)>/g;
        let m, selVal = null;
        while ((m = re.exec(this._innerHTML))) {
          const isSel = /\bselected\b/.test(m[1] + ' ' + m[3]);
          this.options.push({ value: m[2], disabled: false, selected: isSel });
          if (isSel) selVal = m[2];
        }
        if (selVal !== null) this.value = selVal;
        else if (this.options.length > 0 && !this.options.some(o => o.value === this.value)) this.value = this.options[0].value;
      }
    }
    get textContent() { return this._textContent; }
    set textContent(v) { this._textContent = String(v); }
    get innerText() { return this._textContent || this._innerHTML; }
    appendChild(child) {
      this.children.push(child);
      if (this.id === 'toast-container' && child.textContent) toasts.push(child.textContent);
      return child;
    }
    remove() {}
    setAttribute(k, v) { this._attrs[k] = String(v); }
    getAttribute(k) { return this._attrs[k] ?? null; }
    insertAdjacentHTML(_pos, html) { this._innerHTML += html; }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    querySelector(sel) {
      if (sel === '.pair-a') return this._pairA || null;
      if (sel === '.pair-b') return this._pairB || null;
      if (sel === '.pair-del') return this._pairDel || (this._pairDel = new FakeElement('button'));
      return null;
    }
    querySelectorAll(sel) {
      if (sel === '.pair-row') return this.children;
      return [];
    }
    matches() { return false; }
    closest() { return null; }
    showModal() { this.open = true; }
    close() { this.open = false; }
    focus() {}
    select() {}
    click() {}
  }

  function getEl(id, tag = 'div') {
    if (!elements.has(id)) elements.set(id, new FakeElement(tag, id));
    return elements.get(id);
  }

  // Pre-seed known select/input/dialog IDs
  for (const id of ['pvA1','pvA2','pvB1','pvB2','cA','cB','cType','rankFilter','dlgRank','bulkRank','tTeamA','tTeamB']) {
    getEl(id, 'select');
  }
  for (const id of ['filter','inpMinutes','inpCourts','inpMentorGap','dlgPid','dlgName','bulkText','tGames']) {
    getEl(id, 'input');
  }
  for (const id of ['chkAdmin','chkForce','dlgActive','bulkReplace']) {
    getEl(id, 'input');
  }
  for (const id of ['dlgTraining','dlgHN','dlgPlayer','dlgBulk','dlgReplace','dlgPreview','dlgActions','dlgFinish','dlgStats','dlgHistory','dlgMatrix','dlgConfirmRemove']) {
    getEl(id, 'dialog');
  }

  const document = {
    body: new FakeElement('body'),
    getElementById(id) { return getEl(id); },
    createElement(tag) {
      const el = new FakeElement(tag);
      if (tag === 'div') {
        // Support pair-row children created by addPairRow
        const origSet = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'innerHTML').set;
        Object.defineProperty(el, 'innerHTML', {
          get() { return this._innerHTML; },
          set(v) {
            origSet.call(this, v);
            if (String(v).includes('class="pair-a')) {
              const aMatch = String(v).match(/class="pair-a[\s\S]*?<option value="([^"]*)" selected/);
              const bMatch = String(v).match(/class="pair-b[\s\S]*?<option value="([^"]*)" selected/);
              this._pairA = new FakeElement('select');
              this._pairA.value = aMatch ? aMatch[1] : '';
              this._pairB = new FakeElement('select');
              this._pairB.value = bMatch ? bMatch[1] : '';
            }
          }
        });
      }
      return el;
    },
    querySelector(sel) {
      if (sel.startsWith('[data-timer="')) {
        // Mimic real browser SyntaxError on unescaped quotes/brackets in CSS selector
        const inner = sel.slice(13, -2);
        if (/["\\[\]]/.test(inner)) throw new SyntaxError(`Invalid selector: ${sel}`);
        return null;
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '#tPairs .pair-row') return getEl('tPairs').children;
      if (sel === '[data-timer]') return [];
      if (sel === '[data-wait][data-enq]') return [];
      return [];
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    execCommand() { return true; }
  };

  const localStorage = {
    getItem(k) { return storage.has(k) ? storage.get(k) : null; },
    setItem(k, v) { storage.set(k, String(v)); },
    removeItem(k) { storage.delete(k); }
  };

  let fakeConfirm = typeof confirmResult === 'function' ? confirmResult : () => confirmResult;

  const vmMath = seed !== undefined ? Object.assign(Object.create(Math), { random: mulberry32(seed) }) : Math;
  let vmDate = Date;
  if (clockStart !== undefined) {
    let clock = clockStart;
    const RealDate = Date;
    vmDate = class DeterministicDate extends RealDate {
      constructor(...args) {
        if (args.length === 0) super((clock += clockStep));
        else super(...args);
      }
      static now() {
        clock += clockStep;
        return clock;
      }
    };
  }

  const sandbox = {
    console,
    Math: vmMath, Date: vmDate, Number, String, Boolean, Array, Object, Set, Map, RegExp, Error, JSON,
    Uint8Array, Int32Array, Float64Array,
    parseInt, parseFloat, isNaN, isFinite,
    structuredClone,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    Blob: class FakeBlob { constructor(parts, opts) { this.parts = parts; this.opts = opts; } },
    URL: {
      createObjectURL: () => 'blob:fake-url',
      revokeObjectURL: (u) => revokedUrls.push(u)
    },
    navigator: {},
    location: { reload() {} },
    localStorage,
    document,
    confirm: (msg) => { confirms.push(msg); return fakeConfirm(msg); },
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    isSecureContext: false
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const ctx = vm.createContext(sandbox);
  vm.runInContext(SCRIPT_CODE, ctx, { filename: 'index.html' });

  return {
    ctx,
    storage,
    toasts,
    confirms,
    revokedUrls,
    getEl,
    setConfirm(fn) { fakeConfirm = typeof fn === 'function' ? fn : () => fn; },
    dispatchWindow(type, ev) {
      for (const fn of (windowListeners.get(type) || [])) fn(ev);
    },
    getState() { return vm.runInContext('S', ctx); },
    setState(next) { ctx.__nextS = next; vm.runInContext('S = __nextS; delete globalThis.__nextS;', ctx); },
    eval(code) { return vm.runInContext(code, ctx); }
  };
}

// =========================================================================
// 0. HTML Structure & Static Checks
// =========================================================================
test('HTML structure: #inpMinutes max=60, --bg-rank-F defined, no dead #removeCountdown', () => {
  assert.match(HTML, /id="inpMinutes"[^>]*max="60"/, '#inpMinutes should have max="60"');
  assert.match(HTML, /--bg-rank-F\s*:/, ':root should define --bg-rank-F');
  assert.doesNotMatch(HTML, /id="removeCountdown"/, 'dead #removeCountdown should be removed');
  assert.doesNotMatch(HTML, /let removeInterval/, 'dead removeInterval should be removed');
});

// =========================================================================
// 1. P0.1 Crash fixes (renderTeam, normalizeState, pruneOrphans, btnSeed, undoLastGame)
// =========================================================================
test('P0.1: renderTeam handles orphan/missing player ID without throwing and adds a11y attributes to .slot', () => {
  const h = createHarness();
  const html = h.eval(`renderTeam(['nonexistent_id', null], 'c1', 'A')`);
  assert.match(html, /class="slot"/);
  assert.match(html, /role="button"/);
  assert.match(html, /tabindex="0"/);
});

test('P0.1: normalizeState and pruneOrphans strip orphan player IDs from S.courts[].match', () => {
  const h = createHarness();
  const raw = {
    settings: { COURTS: 2 },
    players: [
      { id: 'p1', name: 'A', rank: 'M', originalRank: 'M', active: false },
      { id: 'p2', name: 'B', rank: 'M', originalRank: 'M', active: false }
    ],
    courts: [
      { id: 'c1', label: 'สนาม 1', match: { id: 'm1', court: 'c1', startedAt: 1000, teamA: ['p1', 'ghost1'], teamB: ['p2', 'ghost2'] } },
      { id: 'c2', label: 'สนาม 2', match: { id: 'm2', court: 'c2', startedAt: 1000, teamA: ['ghost3', 'ghost4'], teamB: ['ghost5', 'ghost6'] } }
    ],
    history: []
  };
  const clean = h.ctx.normalizeState(raw);
  assert.deepEqual(clean.courts[0].match.teamA, ['p1', null]);
  assert.deepEqual(clean.courts[0].match.teamB, ['p2', null]);
  assert.equal(clean.courts[1].match, null, 'all-orphan match should become null');

  // Test pruneOrphans when a player on court is deleted
  h.setState(clean);
  h.eval(`S.players = S.players.filter(p => p.id !== 'p1'); pruneOrphans();`);
  assert.deepEqual(h.getState().courts[0].match.teamA, [null, null]);
  assert.deepEqual(h.getState().courts[0].match.teamB, ['p2', null]);
  h.eval(`S.players = []; pruneOrphans();`);
  assert.equal(h.getState().courts[0].match, null);
});

test('P0.1: btnSeed clears active matches before replacing S.players', () => {
  const h = createHarness({ confirmResult: true });
  h.eval(`autoAssign();`);
  assert.ok(h.getState().courts.some(c => c.match !== null), 'should have active match before seed');
  h.getEl('btnSeed').onclick();
  assert.ok(h.getState().courts.every(c => c.match === null), 'all courts should be cleared after btnSeed');
  assert.equal(h.getState().players.length, 20);
});

test('P0.1: undoLastGame refuses cleanly when a player from the last game was deleted', () => {
  const h = createHarness({ confirmResult: true });
  h.eval(`
    const ids = S.players.slice(0, 4).map(p => p.id);
    startMatch(S.courts[0], [ids[0], ids[1]], [ids[2], ids[3]]);
    finishMatch(S.courts[0]);
    S.players = S.players.filter(p => p.id !== ids[0]);
  `);
  const histBefore = h.getState().history.length;
  h.ctx.undoLastGame();
  assert.equal(h.getState().history.length, histBefore, 'history should not be popped');
  assert.equal(h.getState().courts[0].match, null, 'court should remain empty');
  assert.ok(h.toasts.some(t => t.includes('ถูกลบออกจากรายชื่อแล้ว')), 'should toast warning');
});

// =========================================================================
// 2. P0.2 Rank F mid-game flip
// =========================================================================
test('P0.2: Rank F does NOT flip mid-game during game 3, records H, and flips to M after game 3 finishes', () => {
  const h = createHarness();
  h.eval(`
    S.players = [
      mkPlayer('Flex1', 'F'),
      mkPlayer('M1', 'M'),
      mkPlayer('M2', 'M'),
      mkPlayer('M3', 'M')
    ];
    S.courts = mkCourts(1);
    S.history = [];
    render();
  `);
  const [fId, m1, m2, m3] = h.getState().players.map(p => p.id);

  // Play and finish games 1 and 2
  for (let g = 1; g <= 2; g++) {
    h.eval(`startMatch(S.courts[0], ['${fId}', '${m1}'], ['${m2}', '${m3}']); render();`);
    assert.equal(h.ctx.getPlayer(fId).rank, 'H', `during game ${g}, F should be H`);
    h.eval(`finishMatch(S.courts[0]);`);
  }

  // Start game 3: 2 completed + 1 in progress -> MUST still be H!
  h.eval(`startMatch(S.courts[0], ['${fId}', '${m1}'], ['${m2}', '${m3}']); render();`);
  assert.equal(h.ctx.getPlayer(fId).rank, 'H', 'during game 3 (mid-game), F must remain H');

  // Finish game 3 -> recorded ranksA should contain H, and AFTER finish F flips to M
  h.eval(`finishMatch(S.courts[0]);`);
  const g3 = h.getState().history[2];
  assert.equal(g3.ranksA, 'HM', 'game 3 should be recorded as HM, not MM');
  assert.equal(g3.ranksById[fId], 'H', 'game 3 ranksById should record H');
  assert.equal(h.ctx.getPlayer(fId).rank, 'M', 'after game 3 finishes, F should flip to M for game 4');
});

// =========================================================================
// 3. P0.3 p.active vs onCourt(p.id) separation
// =========================================================================
test('P0.3: latecomer baseGames, trainingState, queueCount/showLagAlert, and searchMatch handle on-court players properly', () => {
  const h = createHarness();
  h.eval(`
    S.players = [
      mkPlayer('P1', 'M'), mkPlayer('P2', 'M'), mkPlayer('P3', 'M'), mkPlayer('P4', 'M')
    ];
    S.courts = mkCourts(1);
    S.history = [];
    // Simulate 5 finished games for all 4 players
    for (let i = 0; i < 5; i++) {
      startMatch(S.courts[0], [S.players[0].id, S.players[1].id], [S.players[2].id, S.players[3].id]);
      finishMatch(S.courts[0]);
    }
    // Put all 4 players on court (now ALL players have p.active === false, timesPlayedToday === 6)
    startMatch(S.courts[0], [S.players[0].id, S.players[1].id], [S.players[2].id, S.players[3].id]);
    render();
  `);

  // 1) Queue count should show (4/4), not (0/4)
  assert.equal(h.getEl('queueCount').textContent, '(4/4)');

  // 2) Add latecomer via dlgSave while everyone else is on court
  h.getEl('dlgPid').value = '';
  h.getEl('dlgName').value = 'Late1';
  h.getEl('dlgRank').value = 'M';
  h.getEl('dlgActive').checked = true;
  h.getEl('dlgSave').onclick({ preventDefault() {} });
  const late1 = h.getState().players.find(p => p.name === 'Late1');
  assert.equal(late1.baseGames, 6, 'latecomer via dlgSave should inherit minGames=6 from on-court players');

  // 3) Add latecomer via btnBulkConfirm while others are on court
  h.getEl('bulkText').value = '1. Late2';
  h.getEl('bulkRank').value = 'M';
  h.getEl('bulkReplace').checked = false;
  h.ctx.renderBulkPreview();
  h.getEl('btnBulkConfirm').onclick();
  const late2 = h.getState().players.find(p => p.name === 'Late2');
  assert.equal(late2.baseGames, 6, 'latecomer via btnBulkConfirm should inherit minGames=6');

  // 4) trainingState should not falsely return team-ahead when all others are on court
  h.eval(`
    const a = S.players.find(p => p.name === 'Late1').id;
    const b = S.players.find(p => p.name === 'Late2').id;
    const c = S.players[0].id, d = S.players[1].id;
    S.training = { team: [a, b], pairs: [{ a: c, b: d, used: 0 }], total: 3, done: 0 };
    recalculateGames();
  `);
  const tState = h.eval(`trainingState(S.training)`);
  assert.equal(tState.code, 'waiting-opponents', 'should wait for opponents, NOT falsely report team-ahead');
});

test('P0.3: searchMatch excludes cooldown players from minGames when relax < 2', () => {
  const h = createHarness();
  h.eval(`
    S.players = [
      mkPlayer('P1', 'M'), mkPlayer('P2', 'M'), mkPlayer('P3', 'M'), mkPlayer('P4', 'M'),
      mkPlayer('CD1', 'M')
    ];
    S.courts = mkCourts(1);
    S.history = [];
    // P1..P4 have 4 games, CD1 has 0 games and is on cooldown
    for (let i = 0; i < 4; i++) {
      S.players[i].baseGames = 4;
    }
    S.players[4].cooldown = 2;
    recalculateGames();
    rebuildMatrices();
  `);
  const ids = h.getState().players.slice(0, 4).map(p => p.id);
  const res = h.ctx.searchMatch(ids, 0);
  assert.ok(res, 'should find a match');
  // If CD1 (0 games) had dragged minGames to 0, all 4 players would get +2,000,000 each = 8,000,000!
  assert.ok(res.score < 1000000, `cooldown player must not skew minGames (score=${res.score})`);
});

// =========================================================================
// 4. P0.4 Queue wait time (enqueuedAt) & inactive new player
// =========================================================================
test('P0.4: editing active player preserves enqueuedAt; adding inactive player respects checkbox; btnActivateAll preserves active wait times', () => {
  const h = createHarness();
  h.eval(`
    S.players = [mkPlayer('Active1', 'M'), mkPlayer('Inactive1', 'M')];
    S.players[0].enqueuedAt = 100000;
    S.players[1].active = false;
    S.players[1].enqueuedAt = 50000;
    render();
  `);
  const p0 = h.getState().players[0];

  // Edit Active1 name & rank -> enqueuedAt MUST stay 100000
  h.getEl('dlgPid').value = p0.id;
  h.getEl('dlgName').value = 'Active1-Renamed';
  h.getEl('dlgRank').value = 'H';
  h.getEl('dlgActive').checked = true;
  h.getEl('dlgSave').onclick({ preventDefault() {} });
  assert.equal(h.ctx.getPlayer(p0.id).enqueuedAt, 100000, 'editing active player must not reset enqueuedAt');

  // Add new player with dlgActive = false -> active MUST be false
  h.getEl('dlgPid').value = '';
  h.getEl('dlgName').value = 'NewInactive';
  h.getEl('dlgRank').value = 'N';
  h.getEl('dlgActive').checked = false;
  h.getEl('dlgSave').onclick({ preventDefault() {} });
  const newP = h.getState().players.find(p => p.name === 'NewInactive');
  assert.equal(newP.active, false, 'new player created with unchecked active must have active=false');

  // btnActivateAll -> Active1 keeps enqueuedAt=100000, Inactive1 gets updated enqueuedAt > 50000
  h.getEl('btnActivateAll').onclick();
  assert.equal(h.ctx.getPlayer(p0.id).enqueuedAt, 100000, 'btnActivateAll must preserve already-active enqueuedAt');
  const p1 = h.getState().players.find(p => p.name === 'Inactive1');
  assert.equal(p1.active, true);
  assert.ok(p1.enqueuedAt > 50000, 'btnActivateAll should update enqueuedAt for previously inactive player');
});

// =========================================================================
// 5. P0.5 Training Mode edit bugs & mid-game substitution
// =========================================================================
test('P0.5: btnTrainingSave resets done/used when team or opponent pair changes, and validates against NEW plan', () => {
  const h = createHarness({ confirmResult: true });
  h.eval(`
    S.players = [
      mkPlayer('T1', 'M'), mkPlayer('T2', 'M'),
      mkPlayer('T3', 'M'), mkPlayer('T4', 'M'),
      mkPlayer('O1', 'M'), mkPlayer('O2', 'M'),
      mkPlayer('O3', 'M'), mkPlayer('O4', 'M')
    ];
    S.courts = mkCourts(1);
    S.history = [];
    const [t1,t2,t3,t4,o1,o2,o3,o4] = S.players.map(p=>p.id);
    S.training = { team: [t1, t2], pairs: [{ a: o1, b: o2, used: 2 }, { a: o3, b: o4, used: 1 }], total: 6, done: 3 };
    render();
  `);
  const [t1,t2,t3,t4,o1,o2,o3,o4] = h.getState().players.map(p => p.id);

  // Case A: Keep same training team [t1, t2], change row 0 opponent from [o1,o2] to [t3,t4], keep row 1 [o3,o4]
  h.ctx.openTrainingDialog();
  const rowsA = h.getEl('tPairs').children;
  rowsA[0]._pairA.value = t3;
  rowsA[0]._pairB.value = t4;
  h.getEl('btnTrainingSave').onclick();
  assert.equal(h.getState().training.done, 3, 'same training team keeps done=3');
  assert.equal(h.getState().training.pairs[0].used, 0, 'changed opponent pair must reset used=0');
  assert.equal(h.getState().training.pairs[1].used, 1, 'unchanged opponent pair keeps used=1');

  // Case B: Change training team from [t1, t2] to [t1, t3] (t1 was previously paired with t2!)
  // Must NOT trigger stale rule violation warning about t1+t2, and must reset done=0 & used=0
  h.confirms.length = 0;
  h.ctx.openTrainingDialog();
  h.getEl('tTeamA').value = t1;
  h.getEl('tTeamB').value = t3;
  const rowsB = h.getEl('tPairs').children;
  rowsB[0]._pairA.value = o1;
  rowsB[0]._pairB.value = o2;
  h.getEl('btnTrainingSave').onclick();
  assert.equal(h.confirms.length, 0, 'changing training pair must validate against NEW plan without stale warnings');
  assert.equal(h.getState().training.done, 0, 'changing training pair must reset done=0');
  assert.equal(h.getState().training.pairs[0].used, 0);
  assert.equal(h.getState().training.pairs[1].used, 0);
});

test('P0.5: Training Mode mid-game substitution does NOT count toward training.done or opponent used', () => {
  const h = createHarness();
  h.eval(`
    S.players = [
      mkPlayer('T1', 'M'), mkPlayer('T2', 'M'),
      mkPlayer('O1', 'M'), mkPlayer('O2', 'M'),
      mkPlayer('Sub', 'M')
    ];
    S.courts = mkCourts(1);
    S.history = [];
    const [t1,t2,o1,o2] = S.players.map(p=>p.id);
    S.training = { team: [t1, t2], pairs: [{ a: o1, b: o2, used: 0 }], total: 4, done: 0 };
    deployTraining(S.courts[0]);
  `);
  const subId = h.getState().players[4].id;

  // Substitute O2 with Sub mid-game (mirroring remove + replace: O2 returns to queue, Sub enters court)
  h.eval(`{
    const outP = getPlayer(S.courts[0].match.teamB[1]);
    outP.active = true;
    S.courts[0].match.teamB[1] = '${subId}';
    getPlayer('${subId}').active = false;
    finishMatch(S.courts[0]);
  }`);
  assert.equal(h.getState().training.done, 0, 'substituted game must NOT increment training.done');
  assert.equal(h.getState().training.pairs[0].used, 0, 'substituted game must NOT increment opponent used');
  assert.equal(h.getState().history[0].trainingGame, undefined, 'history entry should not be tagged as trainingGame');

  // Now play an unmodified training game -> MUST count!
  h.eval(`deployTraining(S.courts[0]); finishMatch(S.courts[0]);`);
  assert.equal(h.getState().training.done, 1, 'unmodified training game must increment training.done');
  assert.equal(h.getState().training.pairs[0].used, 1, 'unmodified training game must increment opponent used');
});

// =========================================================================
// 6. P0.6 autoAssign() candidate pool inside loop
// =========================================================================
test('P0.6: autoAssign recomputes candidate pool per court (handles >20 players and allowForceAssign cooldown)', () => {
  const h = createHarness();
  // 6 normal + 2 cooldown players with allowForceAssign = true and 2 idle courts
  h.eval(`
    S.players = [];
    for (let i = 1; i <= 8; i++) S.players.push(mkPlayer('M' + i, 'M'));
    S.players[6].cooldown = 2;
    S.players[7].cooldown = 2;
    S.settings.allowForceAssign = true;
    S.courts = mkCourts(2);
    S.history = [];
    render();
    autoAssign();
  `);
  assert.ok(h.getState().courts[0].match, 'Court 1 should be assigned');
  assert.ok(h.getState().courts[1].match, 'Court 2 should pull cooldown players via allowForceAssign');
});

// =========================================================================
// 7. P0.7 Empty 0-player match finish
// =========================================================================
test('P0.7: finishMatch on 0-player match clears court without recording history, decrementing cooldown, or counting training', () => {
  const h = createHarness();
  h.eval(`
    S.players = [mkPlayer('P1','M'), mkPlayer('P2','M'), mkPlayer('P3','M'), mkPlayer('P4','M'), mkPlayer('CD','M')];
    S.players[4].cooldown = 2;
    S.courts = mkCourts(1);
    S.history = [];
    const [a,b,c,d] = S.players.map(p=>p.id);
    S.training = { team: [a,b], pairs: [{ a:c, b:d, used:0 }], total: 3, done: 0 };
    deployTraining(S.courts[0]);
    S.courts[0].match.teamA = [null, null];
    S.courts[0].match.teamB = [null, null];
    finishMatch(S.courts[0]);
  `);
  assert.equal(h.getState().courts[0].match, null, 'court should be cleared');
  assert.equal(h.getState().history.length, 0, 'empty match must not be pushed to history');
  assert.equal(h.getState().players[4].cooldown, 2, 'cooldown must not be decremented');
  assert.equal(h.getState().training.done, 0, 'training.done must not be incremented');
});

// =========================================================================
// 8. P1.1 Security & Data Integrity
// =========================================================================
test('P1.1: normalizeState sanitizes malicious IDs, ranksA/ranksB, and syncs settings.COURTS with courts.length', () => {
  const h = createHarness();
  const dirty = {
    settings: { COURTS: 5 },
    players: [
      { id: 'good_1', name: '<b>Bob</b>', rank: 'M' },
      { id: 'bad" onclick="alert(1)', name: 'Evil', rank: 'M' }
    ],
    courts: [
      { id: 'c1', label: 'C1', match: null },
      { id: 'c2', label: 'C2', match: null }
    ],
    history: [
      {
        id: 'h1', court: 'c1', startedAt: 1000, endedAt: 2000,
        teamA: ['good_1'], teamB: ['good_1'],
        ranksA: '<img src=x onerror=alert(1)>',
        ranksB: 'MM'
      }
    ]
  };
  const clean = h.ctx.normalizeState(dirty);
  assert.equal(clean.players.length, 1, 'malicious player id should be dropped');
  assert.equal(clean.players[0].id, 'good_1');
  assert.equal(clean.history[0].ranksA, undefined, 'XSS payload in ranksA must be stripped');
  assert.equal(clean.history[0].ranksB, 'MM', 'valid ranksB preserved');
  assert.equal(clean.settings.COURTS, 2, 'settings.COURTS must sync with courts.length');

  // Render history & stats and verify escaping
  h.setState(clean);
  h.eval(`render(); buildStatsDialog();`);
  const histEl = h.getEl('history');
  const histHTML = histEl.children.map(c => c.innerHTML).join('');
  assert.doesNotMatch(histHTML, /<img/, 'no unescaped img tag');
  assert.doesNotMatch(histHTML, /<b>Bob<\/b>/, 'player name must be HTML-escaped');
  assert.match(histHTML, /&lt;b&gt;Bob&lt;\/b&gt;/);
});

test('P1.1: tickLive does not throw even with special CSS characters in court.id', () => {
  const h = createHarness();
  h.eval(`S.courts[0].id = 'bad"quote]bracket';`);
  assert.doesNotThrow(() => h.ctx.tickLive());
});

test('P1.1: csvCell neutralizes formula injection and handles CR/LF/quotes/commas', () => {
  const h = createHarness();
  assert.equal(h.ctx.csvCell('=SUM(A1:A2)'), "'=SUM(A1:A2)");
  assert.equal(h.ctx.csvCell('+cmd|calc'), "'+cmd|calc");
  assert.equal(h.ctx.csvCell('-1+2'), "'-1+2");
  assert.equal(h.ctx.csvCell('@evil'), "'@evil");
  assert.equal(h.ctx.csvCell('\tformula'), "'\tformula");
  assert.equal(h.ctx.csvCell('a,b'), '"a,b"');
  assert.equal(h.ctx.csvCell('line1\r\nline2'), '"line1\r\nline2"');
  assert.equal(h.ctx.csvCell('=1,2'), `"'=1,2"`);
});

// =========================================================================
// 9. P1.2 Performance Benchmark (searchMatch)
// =========================================================================
test('P1.2: searchMatch performance benchmark (pool=20 and pool=24)', () => {
  const h = createHarness();
  h.eval(`
    S.players = [];
    for (let i = 1; i <= 6; i++) S.players.push(mkPlayer('H' + i, 'H'));
    for (let i = 1; i <= 12; i++) S.players.push(mkPlayer('M' + i, 'M'));
    for (let i = 1; i <= 4; i++) S.players.push(mkPlayer('N' + i, 'N'));
    for (let i = 1; i <= 2; i++) S.players.push(mkPlayer('BG' + i, 'BG'));
    S.courts = mkCourts(3);
    S.history = [];
    recalculateGames();
    rebuildMatrices();
  `);
  const ids20 = h.getState().players.slice(0, 20).map(p => p.id);
  const ids24 = h.getState().players.slice(0, 24).map(p => p.id);

  // Warmup
  h.ctx.searchMatch(ids20, 0);

  const t0 = performance.now();
  const r20 = h.ctx.searchMatch(ids20, 0);
  const ms20 = performance.now() - t0;

  const t1 = performance.now();
  const r24 = h.ctx.searchMatch(ids24, 0);
  const ms24 = performance.now() - t1;

  assert.ok(r20 && r24, 'both benchmarks should return valid matches');
  console.log(`  [Benchmark] searchMatch pool=20: ${ms20.toFixed(2)} ms | pool=24: ${ms24.toFixed(2)} ms`);
  assert.ok(ms20 < 100, `pool=20 should be fast (<100ms), got ${ms20.toFixed(2)}ms`);
  assert.ok(ms24 < 200, `pool=24 should be fast (<200ms), got ${ms24.toFixed(2)}ms`);
});

// =========================================================================
// 10. P2 Domain & UX Polish (BG protection, Preview, rankAtGame, storage sync)
// =========================================================================
test('P2: BG receives the same light-rank protections and HN stats as N', () => {
  const h = createHarness();
  h.eval(`
    S.players = [
      mkPlayer('S1', 'S'), mkPlayer('H1', 'H'), mkPlayer('H2', 'H'),
      mkPlayer('M1', 'M'), mkPlayer('N1', 'N'), mkPlayer('BG1', 'BG'), mkPlayer('BG2', 'BG')
    ];
    S.courts = mkCourts(1);
    S.history = [];
    recalculateGames();
    rebuildMatrices();
  `);
  const [s1, h1, h2, m1, n1, bg1, bg2] = h.getState().players.map(p => p.id);

  // teamIsHNish recognizes H+BG
  assert.equal(h.ctx.teamIsHNish(['H', 'BG']), true);
  // H+H vs H+BG is forbidden (same as H+H vs H+N)
  assert.equal(h.ctx.isForbiddenPairing([h1, h2], [h1, bg1]), true);
  // Unmentored BG vs Heavy is forbidden (e.g. BG+M vs H+N, BG+M vs S+BG, BG+M vs H+BG)
  assert.equal(h.ctx.isForbiddenPairing([m1, bg1], [h1, n1]), true, 'BG+M vs H+N (unmentored BG vs H) must be forbidden');
  assert.equal(h.ctx.isForbiddenPairing([m1, bg1], [s1, bg2]), true, 'BG+M vs S+BG (unmentored BG vs S) must be forbidden');
  assert.equal(h.ctx.isForbiddenPairing([m1, bg1], [h1, bg2]), true, 'BG+M vs H+BG (unmentored BG vs H) must be forbidden');
  // Mentored BG vs Heavy is still allowed (e.g. H+BG vs H+M, S+BG vs H+N)
  assert.equal(h.ctx.isForbiddenPairing([h1, bg1], [h2, m1]), false, 'H+BG vs H+M (mentored BG) should be allowed');
  assert.equal(h.ctx.isForbiddenPairing([s1, bg1], [h1, n1]), false, 'S+BG vs H+N (mentored BG) should be allowed');

  // collectHNStats counts H with BG
  h.eval(`startMatch(S.courts[0], ['${h1}', '${bg1}'], ['${m1}', '${h2}']); finishMatch(S.courts[0]);`);
  const stats = h.ctx.collectHNStats();
  assert.equal(stats.totalGames, 1, 'collectHNStats should count games with H and BG');
  assert.equal(stats.cell.get(`${h1}|${bg1}`).partner, 1);
  assert.equal(stats.cell.get(`${h2}|${bg1}`).opponent, 1);
});

test('P2: openPreviewDialog respects S.reserved and activeTraining()', () => {
  const h = createHarness();
  h.eval(`
    S.players = [mkPlayer('A1','M'), mkPlayer('A2','M'), mkPlayer('B1','M'), mkPlayer('B2','M'), mkPlayer('C1','M'), mkPlayer('C2','M')];
    S.courts = mkCourts(1);
    S.history = [];
    const [a1,a2,b1,b2] = S.players.map(p=>p.id);
    S.reserved = { teamA: [a1, a2], teamB: [b1, b2] };
    render();
  `);
  const [a1, a2, b1, b2, c1, c2] = h.getState().players.map(p => p.id);
  h.ctx.openPreviewDialog();
  assert.match(h.getEl('previewCourtLabel').textContent, /จากคิวจอง/);
  assert.equal(h.getEl('pvA1').value, a1);
  assert.equal(h.getEl('pvB2').value, b2);

  // Now test activeTraining() when S.reserved is null
  h.eval(`
    S.reserved = null;
    S.training = { team: ['${a1}', '${a2}'], pairs: [{ a: '${c1}', b: '${c2}', used: 0 }], total: 3, done: 0 };
    render();
  `);
  h.ctx.openPreviewDialog();
  assert.match(h.getEl('previewCourtLabel').textContent, /เกมซ้อมทีม/);
  assert.equal(h.getEl('pvA1').value, a1);
  assert.equal(h.getEl('pvB1').value, c1);
});

test('P2: rankAtGame preserves rank at play time even if player rank is edited later', () => {
  const h = createHarness();
  h.eval(`
    S.players = [mkPlayer('P1','N'), mkPlayer('P2','M'), mkPlayer('P3','M'), mkPlayer('P4','M')];
    S.courts = mkCourts(1);
    S.history = [];
    startMatch(S.courts[0], [S.players[0].id, S.players[1].id], [S.players[2].id, S.players[3].id]);
    finishMatch(S.courts[0]);
    // Edit P1 rank from N to H after the game
    S.players[0].rank = 'H';
    S.players[0].originalRank = 'H';
  `);
  const p1Id = h.getState().players[0].id;
  assert.equal(h.ctx.rankAtGame(p1Id, 0), 'N', 'rankAtGame must return N from snapshot, not edited H');
});

test('P2: cross-tab storage event listener reloads state and shows toast', () => {
  const h = createHarness();
  const payload = JSON.stringify({
    settings: { COURTS: 2 },
    players: [{ id: 'tab_p1', name: 'FromOtherTab', rank: 'H', originalRank: 'H', active: true }],
    courts: [{ id: 'tc1', label: 'สนาม A', match: null }, { id: 'tc2', label: 'สนาม B', match: null }],
    history: []
  });
  h.dispatchWindow('storage', { key: 'badm_mgr_v26_master', newValue: payload });
  assert.equal(h.getState().players.length, 1);
  assert.equal(h.getState().players[0].name, 'FromOtherTab');
  assert.ok(h.toasts.some(t => t.includes('อัปเดตข้อมูลจากแท็บอื่นแล้ว')));
});

// =========================================================================
// 9b. P1.2 Functional equivalence of pre-indexed searchMatch with constraints & mustId
// =========================================================================
test('P1.2: pre-indexed searchMatch enforces FORBIDDEN_TOGETHER, OPPONENTS_ONLY, TEAMMATES_ALWAYS, and mustId', () => {
  const h = createHarness();
  h.eval(`
    S.players = [
      mkPlayer('P1','M'), mkPlayer('P2','M'), mkPlayer('P3','M'),
      mkPlayer('P4','M'), mkPlayer('P5','M'), mkPlayer('P6','M')
    ];
    S.courts = mkCourts(1);
    S.history = [];
    const [p1,p2,p3,p4,p5,p6] = S.players.map(p=>p.id);
    S.constraints = [
      { id: 'r1', a: p1, b: p2, type: 'TEAMMATES_ALWAYS' },
      { id: 'r2', a: p1, b: p3, type: 'FORBIDDEN_TOGETHER' },
      { id: 'r3', a: p4, b: p5, type: 'OPPONENTS_ONLY' }
    ];
    recalculateGames();
    rebuildMatrices();
  `);
  const [p1, p2, p3, p4, p5, p6] = h.getState().players.map(p => p.id);
  const res = h.ctx.searchMatch([p1, p2, p3, p4, p5, p6], 0, p1);
  assert.ok(res, 'should find valid match with mustId=p1');
  const all = [...res.teamA, ...res.teamB];
  assert.ok(all.includes(p1), 'mustId p1 must be included');
  assert.ok(all.includes(p2), 'TEAMMATES_ALWAYS partner p2 must be included');
  assert.ok(!all.includes(p3), 'FORBIDDEN_TOGETHER p3 must be excluded');
  const p1p2SameTeam = (res.teamA.includes(p1) && res.teamA.includes(p2)) || (res.teamB.includes(p1) && res.teamB.includes(p2));
  assert.ok(p1p2SameTeam, 'p1 and p2 must be on the same team');
  if (all.includes(p4) && all.includes(p5)) {
    const p4p5SameTeam = (res.teamA.includes(p4) && res.teamA.includes(p5)) || (res.teamB.includes(p4) && res.teamB.includes(p5));
    assert.ok(!p4p5SameTeam, 'OPPONENTS_ONLY p4 and p5 must be on opposite teams');
  }
});

// =========================================================================
// 11. Multi-round Simulation (13 rounds x 3 courts = 39 games, all ranks incl. BG & F)
// =========================================================================
test('Simulation: 13 rounds x 3 courts (39 games) with mixed ranks (2S/4H/4F/6M/2N/2BG) maintains fairness and BG protection', () => {
  // Deterministic PRNG + monotonic clock eliminate flakiness from Date.now() ties in finishMatch() enqueuedAt
  const h = createHarness({ seed: 42, clockStart: 2_000_000, clockStep: 1000 });
  h.eval(`
    const specs = [
      ['S1','S'], ['S2','S'],
      ['H1','H'], ['H2','H'], ['H3','H'], ['H4','H'],
      ['F1','F'], ['F2','F'], ['F3','F'], ['F4','F'],
      ['M1','M'], ['M2','M'], ['M3','M'], ['M4','M'], ['M5','M'], ['M6','M'],
      ['N1','N'], ['N2','N'],
      ['BG1','BG'], ['BG2','BG']
    ];
    S.players = specs.map(([name, rank], idx) => {
      const p = mkPlayer(name, rank);
      p.id = 'sim_' + String(idx + 1).padStart(2, '0');
      p.enqueuedAt = 1000000 + idx * 1000;
      return p;
    });
    S.courts = mkCourts(3);
    S.history = [];
    render();
  `);

  let heavyVsBgOppGames = 0;
  let unmentoredHeavyVsBgGames = 0;
  let forbiddenBgGames = 0;
  for (let round = 0; round < 13; round++) {
    h.eval(`autoAssign();`);
    for (const c of h.getState().courts) {
      assert.ok(c.match, `Round ${round + 1}: all 3 courts should be assigned`);
      h.ctx.finishMatch(c);
    }
  }

  const state = h.getState();
  assert.equal(state.history.length, 39, 'should complete 39 games');

  const counts = state.players.map(p => p.timesPlayedToday);
  const minG = Math.min(...counts);
  const maxG = Math.max(...counts);
  const spread = maxG - minG;

  const isHeavy = r => r === 'H' || r === 'S';
  const isLight = r => r === 'N' || r === 'BG';
  const W = state.settings.SKILL_WEIGHTS;

  // Inspect every game involving BG: count heavy-vs-BG opponent games, unmentored mismatches, and forbidden pairings
  for (let i = 0; i < state.history.length; i++) {
    const g = state.history[i];
    const rA = g.teamA.map(id => h.ctx.rankAtGame(id, i));
    const rB = g.teamB.map(id => h.ctx.rankAtGame(id, i));
    const aHasBg = rA.includes('BG');
    const bHasBg = rB.includes('BG');
    const aHasHeavy = rA.some(isHeavy);
    const bHasHeavy = rB.some(isHeavy);

    if ((aHasHeavy && bHasBg) || (bHasHeavy && aHasBg)) {
      heavyVsBgOppGames++;
      const aUnmentored = aHasBg && !aHasHeavy && bHasHeavy;
      const bUnmentored = bHasBg && !bHasHeavy && aHasHeavy;
      if (aUnmentored || bUnmentored) unmentoredHeavyVsBgGames++;
    }

    if (aHasBg || bHasBg) {
      const aOnlyH = rA.every(isHeavy), bOnlyH = rB.every(isHeavy);
      const aOnlyL = rA.every(isLight), bOnlyL = rB.every(isLight);
      const aOnlyM = rA.every(r => r === 'M'), bOnlyM = rB.every(r => r === 'M');
      const diff = Math.abs(rA.reduce((s, r) => s + (W[r] || 0), 0) - rB.reduce((s, r) => s + (W[r] || 0), 0));
      if (
        (aOnlyH && bOnlyL) || (bOnlyH && aOnlyL) ||
        (aHasHeavy && bOnlyL) || (bHasHeavy && aOnlyL) ||
        (aOnlyM && bOnlyL) || (bOnlyM && aOnlyL) ||
        (aOnlyH && bHasBg) || (bOnlyH && aHasBg) ||
        diff > (state.settings.MAX_SKILL_DIFF ?? 2)
      ) {
        forbiddenBgGames++;
      }
    }
  }

  console.log(`  [Simulation] 39 games | min=${minG} max=${maxG} spread=${spread} | heavy-vs-BG=${heavyVsBgOppGames}/39 (unmentored=${unmentoredHeavyVsBgGames}, forbidden=${forbiddenBgGames})`);
  assert.ok(spread <= 2, `game spread should be <= 2, got ${spread} (min=${minG}, max=${maxG})`);
  assert.equal(forbiddenBgGames, 0, `forbidden BG pairings must be 0, got ${forbiddenBgGames}`);
  assert.equal(unmentoredHeavyVsBgGames, 0, `unmentored heavy-vs-BG games should be 0, got ${unmentoredHeavyVsBgGames}`);
  assert.ok(heavyVsBgOppGames <= 3, `heavy-vs-BG opponent games should be strongly minimized (<=3), got ${heavyVsBgOppGames}`);

  // Also verify across 5 deterministic shuffled player orders (incl. seeds 4 & 6 that previously triggered BG+M vs H+N / S+BG)
  for (const shuffleSeed of [4, 6, 15, 19, 42]) {
    const hs = createHarness({ seed: shuffleSeed, clockStart: 2_000_000, clockStep: 1000 });
    hs.eval(`
      const specs = [
        ['S1','S'], ['S2','S'],
        ['H1','H'], ['H2','H'], ['H3','H'], ['H4','H'],
        ['F1','F'], ['F2','F'], ['F3','F'], ['F4','F'],
        ['M1','M'], ['M2','M'], ['M3','M'], ['M4','M'], ['M5','M'], ['M6','M'],
        ['N1','N'], ['N2','N'],
        ['BG1','BG'], ['BG2','BG']
      ];
      for (let i = specs.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [specs[i], specs[j]] = [specs[j], specs[i]];
      }
      S.players = specs.map(([name, rank], idx) => {
        const p = mkPlayer(name, rank);
        p.id = 'sim_' + String(idx + 1).padStart(2, '0');
        p.enqueuedAt = 1000000 + idx * 1000;
        return p;
      });
      S.courts = mkCourts(3);
      S.history = [];
      render();
      for (let round = 0; round < 13; round++) {
        autoAssign();
        for (const c of S.courts) finishMatch(c);
      }
    `);
    const st = hs.getState();
    assert.equal(st.history.length, 39, `seed=${shuffleSeed}: should complete 39 games`);
    for (let i = 0; i < st.history.length; i++) {
      const g = st.history[i];
      const rA = g.teamA.map(id => hs.ctx.rankAtGame(id, i));
      const rB = g.teamB.map(id => hs.ctx.rankAtGame(id, i));
      const aUnm = rA.includes('BG') && !rA.some(isHeavy) && rB.some(isHeavy);
      const bUnm = rB.includes('BG') && !rB.some(isHeavy) && rA.some(isHeavy);
      assert.equal(aUnm || bUnm, false, `seed=${shuffleSeed} game #${i + 1}: unmentored BG vs Heavy (${rA.join('+')} vs ${rB.join('+')})`);
    }
  }
});

// =========================================================================
// 12. Regression & Differential Tests (Review Round Fixes)
// =========================================================================
test('P0.6: autoAssign with >20 players (26 players, 3 courts) recomputes candidate pool per court', () => {
  const h = createHarness();
  h.eval(`
    S.players = [];
    for (let i = 1; i <= 26; i++) {
      const p = mkPlayer('M' + i, 'M');
      p.id = 'p_' + String(i).padStart(2, '0');
      p.enqueuedAt = 100000 + i * 100;
      S.players.push(p);
    }
    // Give first 10 players 0 games, next 10 players 1 game, last 6 players 1 game
    // Wait: make first 20 have 1 game except make players 21..26 have 2 games, and courts=6
    S.courts = mkCourts(6);
    S.history = [];
    render();
    autoAssign();
  `);
  const assignedCourts = h.getState().courts.filter(c => c.match !== null);
  assert.equal(assignedCourts.length, 6, 'all 6 courts (24 players > 20 cap) should be assigned via per-court pool recomputation');
  const assignedIds = new Set(assignedCourts.flatMap(c => [...c.match.teamA, ...c.match.teamB]));
  assert.equal(assignedIds.size, 24, '24 distinct players should be on court (beyond first 20)');
});

test('P2: openPreviewDialog resolves S.reserved with auto-substitute and deployPreviewMatch clears note/reserved accurately', () => {
  const h = createHarness({ confirmResult: true });
  h.eval(`
    S.players = [
      mkPlayer('R1','M'), mkPlayer('R2','M'), mkPlayer('R3','M'), mkPlayer('R4','M'),
      mkPlayer('Q1','M'), mkPlayer('Q2','M'), mkPlayer('Q3','M'), mkPlayer('Q4','M')
    ];
    S.courts = mkCourts(2);
    S.history = [];
    const [r1,r2,r3,r4,q1,q2,q3,q4] = S.players.map(p=>p.id);
    // R1 is currently playing on Court 1 with Q2, Q3, Q4; Q1 is free in queue
    startMatch(S.courts[0], [r1, q2], [q3, q4]);
    S.reserved = { teamA: [r1, r2], teamB: [r3, r4] };
    render();
  `);
  const [r1, r2, r3, r4, q1] = h.getState().players.map(p => p.id);

  // Preview should resolve reserved match by substituting Q1 for busy R1
  h.ctx.openPreviewDialog();
  assert.match(h.getEl('previewCourtLabel').textContent, /จากคิวจอง/);
  assert.equal(h.getEl('pvA1').value, q1, 'busy R1 should be auto-substituted with Q1 in Preview');
  assert.equal(h.getEl('pvA2').value, r2);

  // Deploying the resolved reserved match should clear S.reserved and set note='จากคิวจอง'
  h.ctx.deployPreviewMatch(h.getState().courts[1]);
  assert.equal(h.getState().reserved, null, 'S.reserved should be cleared after deploying resolved preview');
  assert.equal(h.getState().courts[1].match.note, 'จากคิวจอง');
});

test('P0.5/P2: deployPreviewMatch does NOT tag note as เกมซ้อมทีม when user edits players away from training plan', () => {
  const h = createHarness({ confirmResult: true });
  h.eval(`
    S.players = [
      mkPlayer('T1','M'), mkPlayer('T2','M'),
      mkPlayer('O1','M'), mkPlayer('O2','M'),
      mkPlayer('Other','M')
    ];
    S.courts = mkCourts(1);
    S.history = [];
    const [t1,t2,o1,o2] = S.players.map(p=>p.id);
    S.training = { team: [t1, t2], pairs: [{ a: o1, b: o2, used: 0 }], total: 3, done: 0 };
    render();
  `);
  const [t1, t2, o1, _o2, other] = h.getState().players.map(p => p.id);

  h.ctx.openPreviewDialog();
  assert.match(h.getEl('previewCourtLabel').textContent, /เกมซ้อมทีม/);
  // User edits pvB2 from O2 to Other before deploying
  h.getEl('pvB2').value = other;
  h.ctx.deployPreviewMatch(h.getState().courts[0]);

  const m = h.getState().courts[0].match;
  assert.equal(m.trainingGame, undefined, 'edited preview match must not have trainingGame');
  assert.notEqual(m.note, 'เกมซ้อมทีม', 'edited preview match must not carry stale เกมซ้อมทีม note');
  const st = h.eval(`trainingState(S.training)`);
  assert.equal(st.code, 'playing-other', 'trainingState must report playing-other, not playing-training');
});

test('P2: cross-tab storage event with newValue=null resets state cleanly', () => {
  const h = createHarness();
  h.eval(`S.players = [mkPlayer('OldOnly', 'H')]; render();`);
  assert.equal(h.getState().players.length, 1);

  h.dispatchWindow('storage', { key: 'badm_mgr_v26_master', newValue: null });
  assert.equal(h.getState().players.length, 10, 'cleared storage should reset to default seeded players');
  assert.ok(h.toasts.some(t => t.includes('แท็บอื่นล้างข้อมูลแล้ว')));
});

test('P1.2: differential test — pre-indexed searchMatch matches un-indexed reference score & selection exactly', () => {
  const h = createHarness({ seed: 123, clockStart: 2_000_000, clockStep: 1000 });

  // Straightforward un-indexed reference implementation of searchMatch
  function referenceSearchMatch(ids, relax, mustId = null) {
    const S = h.getState();
    const { encounterMatrix, teammateMatrix, opponentMatrix, isHeavyRank, isLightRank, SCORE } =
      h.eval('({ encounterMatrix, teammateMatrix, opponentMatrix, isHeavyRank, isLightRank, SCORE })');
    const M = ids.length;
    if (M < 4) return null;
    if (mustId && !ids.includes(mustId)) return null;

    let fairPlayers = relax < 2
      ? S.players.filter(p => (p.active && (p.cooldown || 0) === 0) || h.ctx.onCourt(p.id))
      : S.players.filter(p => h.ctx.isPresent(p));
    if (!fairPlayers.length) fairPlayers = S.players.filter(p => h.ctx.isPresent(p));
    const minGames = fairPlayers.length ? Math.min(...fairPlayers.map(p => p.timesPlayedToday)) : 0;
    const isStrictPhase = minGames >= 3;
    const REPEAT_PENALTY_SCALE = Math.max(1, 1 + S.history.length / 6);
    const MENTOR_GAP = S.settings.MENTOR_GAP ?? 2;
    const WIN = h.ctx.recencyWindows(Math.max(1, S.courts.length));
    const recentNoRepeat = h.ctx.recentPairCounts(WIN.noRepeat);
    const recentEnc = h.ctx.recentPairCounts(WIN.enc);
    const recentPlayed = new Map();
    for (const g of S.history.slice(-WIN.played))
      for (const id of [...(g.teamA || []), ...(g.teamB || [])]) if (id) recentPlayed.set(id, (recentPlayed.get(id) || 0) + 1);
    const lastGame = S.history[S.history.length - 1];
    const justPlayed = new Set(lastGame ? [...(lastGame.teamA || []), ...(lastGame.teamB || [])] : []);
    const poolSet = new Set(ids);

    let best = null;
    for (let i = 0; i < M; i++) for (let j = i + 1; j < M; j++) for (let k = j + 1; k < M; k++) for (let l = k + 1; l < M; l++) {
      const four = [ids[i], ids[j], ids[k], ids[l]];
      if (mustId && !four.includes(mustId)) continue;
      if (relax < 2 && four.some(id => (h.ctx.getPlayer(id)?.cooldown || 0) > 0)) continue;

      let tmOk = true;
      for (const id of four) {
        for (const pt of h.ctx.getAlwaysTeammatesPartners(id)) {
          if (poolSet.has(pt) && !four.includes(pt)) { tmOk = false; break; }
        }
        if (!tmOk) break;
      }
      if (!tmOk) continue;

      if (relax < 1) {
        let skip = false;
        for (let a = 0; a < 4 && !skip; a++) for (let b = a + 1; b < 4; b++) {
          if (h.ctx.isAlwaysTeammates(four[a], four[b])) continue;
          const rkKey = encounterMatrix.key(four[a], four[b]);
          if ((recentNoRepeat.get(rkKey) || 0) > 0) { skip = true; break; }
          const ra = h.ctx.getPlayer(four[a])?.rank, rb = h.ctx.getPlayer(four[b])?.rank;
          if (((isHeavyRank(ra) && isLightRank(rb)) || (isHeavyRank(rb) && isLightRank(ra))) &&
              encounterMatrix.get(four[a], four[b]) >= 1) { skip = true; break; }
        }
        if (skip) continue;
        if (h.ctx.encounterDiversityScore(four) >= SCORE.DIVERSITY_CAP) continue;
      }

      const splits = [
        [[four[0], four[1]], [four[2], four[3]]],
        [[four[0], four[2]], [four[1], four[3]]],
        [[four[0], four[3]], [four[1], four[2]]]
      ];
      for (const [A, B] of splits) {
        if (!h.ctx.canFormUserConstraints(A, B)) continue;
        const forbidden = h.ctx.isForbiddenPairing(A, B);
        if (forbidden && relax < 2) continue;

        let score = 0;
        if (forbidden) score += SCORE.RELAXED_IMBALANCE;
        for (const id of four) {
          const gd = (h.ctx.getPlayer(id)?.timesPlayedToday || 0) - minGames;
          if (gd >= 2) score += SCORE.GAMES_AHEAD_2;
          else if (gd === 1) score += isStrictPhase ? SCORE.GAMES_AHEAD_1_STRICT : SCORE.GAMES_AHEAD_1_EARLY;
          if (justPlayed.has(id)) score += SCORE.JUST_PLAYED;
          const rp = recentPlayed.get(id) || 0;
          if (rp > 0) score += rp * rp * SCORE.RECENT_PLAYED_SQ;
        }
        for (let a = 0; a < 4; a++) for (let b = a + 1; b < 4; b++) {
          if (h.ctx.isAlwaysTeammates(four[a], four[b])) continue;
          const enc = encounterMatrix.get(four[a], four[b]);
          if (enc === 0) score += SCORE.NEVER_MET * REPEAT_PENALTY_SCALE;
          else if (enc === 1) score += SCORE.MET_ONCE * REPEAT_PENALTY_SCALE;
          else if (enc === 2) score += SCORE.MET_TWICE * REPEAT_PENALTY_SCALE;
          else score += SCORE.MET_MANY * REPEAT_PENALTY_SCALE * (enc - 1);
          const rc = recentEnc.get(encounterMatrix.key(four[a], four[b])) || 0;
          if (rc > 0) score += rc * SCORE.RECENT_ENCOUNTER;
        }
        for (const t of [A, B]) {
          if (!h.ctx.isAlwaysTeammates(t[0], t[1])) {
            const tm = teammateMatrix.get(t[0], t[1]);
            if (tm > 0) score += tm * tm * SCORE.TEAMMATE_REPEAT_SQ * REPEAT_PENALTY_SCALE;
          }
        }
        let rptOpp = 0;
        for (const a of A) for (const b of B) rptOpp += opponentMatrix.get(a, b);
        if (rptOpp > 0) score += rptOpp * rptOpp * SCORE.OPPONENT_REPEAT_SQ * REPEAT_PENALTY_SCALE;

        for (const a of A) for (const b of B) {
          const ra = h.ctx.getPlayer(a)?.rank, rb = h.ctx.getPlayer(b)?.rank;
          if ((isHeavyRank(ra) && isLightRank(rb)) || (isHeavyRank(rb) && isLightRank(ra))) {
            score += SCORE.HEAVY_VS_N;
          }
        }
        for (const t of [A, B]) {
          const r0 = h.ctx.getPlayer(t[0])?.rank, r1 = h.ctx.getPlayer(t[1])?.rank;
          const lightId = (isHeavyRank(r0) && isLightRank(r1)) ? t[1] :
                          (isHeavyRank(r1) && isLightRank(r0)) ? t[0] : null;
          if (lightId) {
            const starve = h.ctx.gamesSinceHeavyPartner(lightId);
            score += starve >= MENTOR_GAP
              ? (SCORE.MENTOR_BASE + SCORE.MENTOR_PER_GAME * Math.min(starve, 10))
              : SCORE.MENTOR_TOO_SOON;
          }
        }
        const rA = h.ctx.teamRanks(A), rB = h.ctx.teamRanks(B);
        if ((h.ctx.teamIsHNish(rA) && h.ctx.teamOnlyMedium(rB)) || (h.ctx.teamIsHNish(rB) && h.ctx.teamOnlyMedium(rA))) {
          score += SCORE.HN_VS_MM;
        }
        score += Math.abs(h.ctx.sumSkill(A) - h.ctx.sumSkill(B)) * SCORE.BALANCE_PER_POINT;
        const isMN = r => r.includes('M') && r.some(isLightRank);
        if (isMN(rA) && isMN(rB)) score += SCORE.MN_BOTH_SIDES;
        score += (i + j + k + l) * SCORE.QUEUE_ORDER;

        if (!best || score < best.score) best = { teamA: A, teamB: B, score };
      }
    }
    return best;
  }

  // Build realistic state with 12 mixed-rank players, 5 history games, constraints, and cooldown
  h.eval(`
    const specs = [
      ['S1','S'], ['H1','H'], ['H2','H'], ['F1','F'], ['F2','F'],
      ['M1','M'], ['M2','M'], ['M3','M'], ['M4','M'],
      ['N1','N'], ['N2','N'], ['BG1','BG']
    ];
    S.players = specs.map(([n, r], i) => {
      const p = mkPlayer(n, r);
      p.id = 'd_' + i;
      return p;
    });
    S.courts = mkCourts(2);
    S.history = [];
    S.constraints = [
      { id: 'c1', a: 'd_1', b: 'd_5', type: 'FORBIDDEN_TOGETHER' },
      { id: 'c2', a: 'd_2', b: 'd_6', type: 'OPPONENTS_ONLY' },
      { id: 'c3', a: 'd_7', b: 'd_8', type: 'TEAMMATES_ALWAYS' }
    ];
    render();
    for (let g = 0; g < 5; g++) {
      autoAssign();
      for (const c of S.courts) if (c.match) finishMatch(c);
    }
    S.players[11].cooldown = 1;
    recalculateGames();
    rebuildMatrices();
  `);

  const ids = h.getState().players.map(p => p.id);
  for (const relax of [0, 1, 2]) {
    for (const mustId of [null, 'd_0', 'd_7', 'd_10']) {
      const fast = h.ctx.searchMatch(ids, relax, mustId);
      const ref = referenceSearchMatch(ids, relax, mustId);
      if (ref === null) {
        assert.equal(fast, null, `Expected null for relax=${relax}, mustId=${mustId}`);
      } else {
        assert.ok(fast, `Expected non-null for relax=${relax}, mustId=${mustId}`);
        assert.deepEqual([...fast.teamA], ref.teamA, `teamA mismatch for relax=${relax}, mustId=${mustId}`);
        assert.deepEqual([...fast.teamB], ref.teamB, `teamB mismatch for relax=${relax}, mustId=${mustId}`);
        assert.ok(Math.abs(fast.score - ref.score) < 1e-6, `score mismatch for relax=${relax}, mustId=${mustId}: fast=${fast.score}, ref=${ref.score}`);
      }
    }
  }
});

test('Defaults: courts 6/7/8, player ปัก, and permanent default forbidden pairs (แป๋ง-ภัทธ, แป้ง-เบล)', () => {
  const h = createHarness();
  const s = h.getState();
  assert.deepEqual([...s.courts.map(c => c.label)], ['สนาม 6', 'สนาม 7', 'สนาม 8']);
  assert.ok(s.players.some(p => p.name === 'ปัก' && p.originalRank === 'H'));
  assert.ok(!s.players.some(p => p.name === 'เก้า'));

  const idOf = name => s.players.find(p => p.name === name)?.id;
  assert.equal(h.ctx.violatesForbiddenTogether(idOf('แป๋ง'), idOf('ภัทธ')), true);
  assert.equal(h.ctx.violatesForbiddenTogether(idOf('แป้ง'), idOf('เบล')), true);

  // Also re-applied when bulk importing with replace=true
  h.eval(`
    document.getElementById('bulkText').value = '1. แป๋ง\\n2. ภัทธ\\n3. แป้ง\\n4. เบล\\n5. เอ';
    renderBulkPreview();
    document.getElementById('bulkRank').value = 'M';
    document.getElementById('bulkReplace').checked = true;
    S.constraints = [];
    document.getElementById('btnBulkConfirm').onclick();
  `);
  const s2 = h.getState();
  const idOf2 = name => s2.players.find(p => p.name === name)?.id;
  assert.equal(h.ctx.violatesForbiddenTogether(idOf2('แป๋ง'), idOf2('ภัทธ')), true);
  assert.equal(h.ctx.violatesForbiddenTogether(idOf2('แป้ง'), idOf2('เบล')), true);
});
