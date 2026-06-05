/* =========================================================================
   Kiosk-Kasse – einfache Kasse mit +/- Eingabe und Excel-Export
   Reines JavaScript, kein Server nötig. Daten liegen lokal im Gerät.
   ========================================================================= */

'use strict';

/* ---------- Speicher / Zustand ----------------------------------------
   Primärspeicher: IndexedDB (überlebt App-Schließen & Handy-Neustart).
   Zusätzlich synchrone localStorage-Sicherung als Notnetz/Migration.
   ---------------------------------------------------------------------- */
const LS_KEY = 'kiosk_data_v1';
const DB_NAME = 'kiosk-db';
const DB_STORE = 'kv';
const STATE_KEY = 'state';

function blankState() {
  return {
    products: [],          // {id, name, price, stock, minStock, soldTotal, mitarbeiterVerzehr}
    cart: {},              // {productId: menge}  -> aktueller Verkauf
    sales: [],             // {ts, items:[{id,name,price,qty}], total, invoice, paid, employee}
    settings: { shopName: 'Kiosk', mitarbeiter: [], aktiverMitarbeiter: '' }
  };
}

let state = blankState();   // wird beim Start asynchron aus IndexedDB geladen
let currentView = 'kasse';

/* --- IndexedDB Mini-Layer --- */
let _dbPromise = null;
function openDB() {
  if (_dbPromise) return _dbPromise;
  _dbPromise = new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => { const db = r.result; if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE); };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return _dbPromise;
}
async function dbGet(key) {
  const db = await openDB();
  return new Promise((res, rej) => { const t = db.transaction(DB_STORE, 'readonly'); const q = t.objectStore(DB_STORE).get(key); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
}
async function dbPut(key, val) {
  const db = await openDB();
  return new Promise((res, rej) => { const t = db.transaction(DB_STORE, 'readwrite'); t.objectStore(DB_STORE).put(val, key); t.oncomplete = () => res(); t.onerror = () => rej(t.error); });
}

function mergeState(s) {
  const base = blankState();
  if (!s) return base;
  return Object.assign(base, s, { settings: Object.assign(base.settings, s.settings || {}) });
}

// Beim Start: aus IndexedDB laden, sonst aus localStorage migrieren
async function loadStateFromDB() {
  let s = null;
  try { s = await dbGet(STATE_KEY); } catch (e) { /* IDB nicht verfügbar */ }
  if (!s || !Array.isArray(s.products)) {
    try {
      const ls = JSON.parse(localStorage.getItem(LS_KEY));
      if (ls && Array.isArray(ls.products)) { s = ls; try { await dbPut(STATE_KEY, mergeState(ls)); } catch (e) {} }
    } catch (e) { /* nichts zu migrieren */ }
  }
  return mergeState(s);
}

// Speichern: IndexedDB (entprellt) + sofortige localStorage-Sicherung
let _dbWriteTimer = null;
function saveState() {
  // synchrone Sicherung (übersteht abruptes Schließen) – Fehler ignorieren (z.B. Quota/Private Mode)
  try { localStorage.setItem(LS_KEY, JSON.stringify(state)); } catch (e) {}
  clearTimeout(_dbWriteTimer);
  _dbWriteTimer = setTimeout(() => { dbPut(STATE_KEY, state).catch(() => {}); }, 250);
  scheduleAutosave();
}

// Sofortiges Schreiben beim App-Wechsel/Schließen, damit nichts verloren geht
function flushNow() {
  try { localStorage.setItem(LS_KEY, JSON.stringify(state)); } catch (e) {}
  dbPut(STATE_KEY, state).catch(() => {});
}

// Speicher als "dauerhaft" markieren, damit das System ihn nicht verdrängt
async function requestPersistentStorage() {
  try {
    if (navigator.storage && navigator.storage.persist) {
      const already = navigator.storage.persisted ? await navigator.storage.persisted() : false;
      if (!already) await navigator.storage.persist();
    }
  } catch (e) { /* nicht unterstützt */ }
}

/* ---------- Hilfsfunktionen ------------------------------------------- */
const euroFmt = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' });
function eur(n) { return euroFmt.format(Number(n) || 0); }
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;' }[c])); }
function uid() { return 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
function getProduct(id) { return state.products.find(p => p.id === id); }

function parseNum(v, integer) {
  if (typeof v === 'number') return integer ? Math.round(v) : v;
  let s = String(v == null ? '' : v).trim();
  if (!s) return 0;
  s = s.replace(/[^\d,.\-]/g, '');                 // Währung/Leerzeichen entfernen
  if (s.indexOf(',') > -1 && s.indexOf('.') > -1) { // "1.234,56" -> "1234.56"
    s = s.replace(/\./g, '').replace(',', '.');
  } else {
    s = s.replace(',', '.');                         // "1,50" -> "1.50"
  }
  const n = parseFloat(s);
  if (isNaN(n)) return 0;
  return integer ? Math.round(n) : n;
}

/* ---------- Warenkorb-Berechnung -------------------------------------- */
function cartTotal() {
  let t = 0;
  for (const id in state.cart) { const p = getProduct(id); if (p) t += (state.cart[id] || 0) * (p.price || 0); }
  return t;
}
function cartCount() {
  let c = 0;
  for (const id in state.cart) c += state.cart[id] || 0;
  return c;
}
function reorderList() {
  return state.products
    .filter(p => (p.minStock || 0) > 0 && (p.stock || 0) <= (p.minStock || 0))
    .map(p => {
      const target = (p.minStock || 0) * 2;
      const sugg = Math.max(target - (p.stock || 0), 1);
      return { p, sugg };
    });
}

/* =========================================================================
   RENDERING
   ========================================================================= */
const viewEl = () => document.getElementById('view');

function renderCurrent() {
  updateTopbar();
  updateReorderBadge();
  updateInvoiceBadge();
  if (currentView === 'kasse') renderKasse();
  else if (currentView === 'rechnungen') renderRechnungen();
  else if (currentView === 'produkte') renderProdukte();
  else if (currentView === 'nachbestellung') renderNachbestellung();
  else if (currentView === 'excel') renderExcel();
}

function updateTopbar() {
  document.getElementById('shopName').textContent = state.settings.shopName || 'Kiosk';
  document.getElementById('cartTotal').textContent = eur(cartTotal());
}
function updateReorderBadge() {
  const n = reorderList().length;
  const b = document.getElementById('reorderBadge');
  if (n > 0) { b.hidden = false; b.textContent = n; } else { b.hidden = true; }
}
function updateInvoiceBadge() {
  const n = openInvoiceCount();
  const b = document.getElementById('invoiceBadge');
  if (b) { if (n > 0) { b.hidden = false; b.textContent = n; } else { b.hidden = true; } }
}

/* ---------- Kasse ----------------------------------------------------- */
function renderKasse() {
  const v = viewEl();
  if (state.products.length === 0) {
    v.innerHTML = `<div class="center-msg">
      <div class="big">🛒</div>
      <p>Noch keine Produkte vorhanden.</p>
      <p>Lege unter <b>Produkte</b> welche an oder importiere deine Excel-Liste unter <b>Excel</b>.</p>
    </div>`;
    return;
  }
  const emps = state.settings.mitarbeiter || [];
  const aktiv = state.settings.aktiverMitarbeiter || '';
  const empBar = emps.length > 0 ? `<div class="emp-bar">
    <span class="emp-label">Mitarbeiter:</span>
    ${emps.map(e => `<button class="emp-btn${e === aktiv ? ' emp-active' : ''}" data-act="set-employee" data-name="${esc(e)}">${esc(e)}</button>`).join('')}
  </div>` : '';
  const tiles = state.products.map(tileHtml).join('');
  const count = cartCount();
  v.innerHTML = `${empBar}<div class="tiles">${tiles}</div>
    <div class="checkout-bar" id="checkoutBar">
      <div class="cb-info">
        <div class="cb-count">${count} Artikel im Verkauf${aktiv ? ` · <b>${esc(aktiv)}</b>` : ''}</div>
        <div class="cb-total">${eur(cartTotal())}</div>
      </div>
      <button class="cb-clear" data-act="clearcart" ${count ? '' : 'disabled'}>Leeren</button>
      <button class="cb-invoice" data-act="invoice" ${count ? '' : 'disabled'}>🧾 Auf Rechnung</button>
      <button class="cb-pay" data-act="checkout" ${count ? '' : 'disabled'}>Bezahlen ✓</button>
    </div>`;
}

function tileHtml(p) {
  const q = state.cart[p.id] || 0;
  const low = (p.minStock || 0) > 0 && (p.stock || 0) <= (p.minStock || 0);
  return `<div class="tile ${q > 0 ? 'active' : ''}" data-id="${p.id}">
    <div class="name">${esc(p.name)}</div>
    <div class="price">${eur(p.price)}</div>
    <div class="stock ${low ? 'low' : ''}">Bestand: ${p.stock || 0}${low ? ' ⚠' : ''}</div>
    <div class="counter">
      <button class="btn-pm btn-minus" data-act="minus" data-id="${p.id}" aria-label="minus">−</button>
      <div class="qty">${q}</div>
      <button class="btn-pm btn-plus" data-act="plus" data-id="${p.id}" aria-label="plus">+</button>
    </div>
  </div>`;
}

// Nur eine Kachel aktualisieren (statt das ganze Raster neu zu bauen)
function updateTile(id) {
  const tile = document.querySelector(`.tile[data-id="${id}"]`);
  if (!tile) return;
  const q = state.cart[id] || 0;
  tile.classList.toggle('active', q > 0);
  const qtyEl = tile.querySelector('.qty');
  if (qtyEl) qtyEl.textContent = q;
}

function updateCheckoutBar() {
  const bar = document.getElementById('checkoutBar');
  if (!bar) return;
  const count = cartCount();
  bar.querySelector('.cb-count').textContent = count + ' Artikel im Verkauf';
  bar.querySelector('.cb-total').textContent = eur(cartTotal());
  bar.querySelector('[data-act="clearcart"]').disabled = !count;
  bar.querySelector('[data-act="invoice"]').disabled = !count;
  bar.querySelector('[data-act="checkout"]').disabled = !count;
}

/* ---------- Produkte verwalten ---------------------------------------- */
function renderProdukte() {
  const v = viewEl();
  const rows = state.products.map(p => `
    <div class="prow" data-id="${p.id}">
      <input class="pf-name" data-field="name" data-id="${p.id}" value="${esc(p.name)}" placeholder="Produktname">
      <div class="prow-fields">
        <label>Preis (€)<input type="number" inputmode="decimal" step="0.01" min="0" data-field="price" data-id="${p.id}" value="${p.price ?? 0}"></label>
        <label>Bestand<input type="number" inputmode="numeric" step="1" data-field="stock" data-id="${p.id}" value="${p.stock ?? 0}"></label>
        <label>Mindest<input type="number" inputmode="numeric" step="1" min="0" data-field="minStock" data-id="${p.id}" value="${p.minStock ?? 0}"></label>
      </div>
      <div class="prow-foot">
        <label class="mv-check"><input type="checkbox" data-field="mitarbeiterVerzehr" data-id="${p.id}" ${p.mitarbeiterVerzehr ? 'checked' : ''}> Mitarbeiter-Verzehr</label>
        <button class="del" data-act="del" data-id="${p.id}">🗑 Löschen</button>
      </div>
    </div>`).join('');

  v.innerHTML = `<div class="section">
    <h2>Produkte verwalten</h2>
    <button class="btn-add" data-act="addproduct">＋ Produkt hinzufügen</button>
    ${rows || '<p class="muted">Noch keine Produkte. Füge oben eins hinzu oder importiere deine Excel-Liste.</p>'}
    <p class="hint"><b>Mindest</b> = Mindestbestand. Fällt der Bestand auf diesen Wert oder darunter,
    erscheint das Produkt automatisch in der Nachbestell-Liste. <b>Mitarbeiter-Verzehr</b> markiert Produkte
    für den separaten Abschnitt in der Wochenliste. Änderungen werden sofort gespeichert.</p>
  </div>`;
}

/* ---------- Nachbestellung -------------------------------------------- */
function renderNachbestellung() {
  const v = viewEl();
  const list = reorderList();
  let body;
  if (list.length === 0) {
    body = `<div class="center-msg"><div class="big">✅</div><p>Alles ausreichend auf Lager.</p>
      <p class="muted">Sobald ein Bestand auf den Mindestbestand oder darunter fällt, erscheint das Produkt hier automatisch.</p></div>`;
  } else {
    const rows = list.map(({ p, sugg }) => `<tr>
        <td>${esc(p.name)}</td>
        <td class="num ${(p.stock||0) < 0 ? 'neg' : ''}">${p.stock || 0}</td>
        <td class="num">${p.minStock || 0}</td>
        <td class="num sugg">${sugg}</td>
        <td class="num">${eur(p.price)}</td>
      </tr>`).join('');
    body = `<table class="rtable">
      <thead><tr><th>Produkt</th><th class="num">Bestand</th><th class="num">Mindest</th><th class="num">Nachbestellen</th><th class="num">Preis</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <p class="hint">„Nachbestellen" ist ein Vorschlag, um den Bestand wieder auf das Doppelte des Mindestbestands aufzufüllen. Diese Liste landet beim Excel-Export im Reiter <b>Nachbestellung</b>.</p>`;
  }
  v.innerHTML = `<div class="section"><h2>Nachbestell-Liste</h2>${body}</div>`;
}

/* ---------- Rechnungen-Ansicht ---------------------------------------- */
function renderRechnungen() {
  const v = viewEl();
  const list = openInvoices();
  if (list.length === 0) {
    v.innerHTML = `<div class="section"><h2>Offene Rechnungen</h2>
      <div class="center-msg"><div class="big">🧾</div><p>Keine offenen Rechnungen.</p>
      <p class="muted">In der <b>Kasse</b> Artikel wählen und auf <b>„Auf Rechnung"</b> tippen, um einen Deckel zu eröffnen.</p></div></div>`;
    return;
  }
  const cards = list.map(inv => {
    const lines = inv.items.map(it =>
      `<div class="inv-line"><span>${it.qty}× ${esc(it.name)}</span><span class="num">${eur(it.qty * it.price)}</span></div>`
    ).join('');
    const since = new Date(inv.firstTs);
    const sinceStr = isNaN(since) ? '' : since.toLocaleString('de-DE');
    return `<div class="inv-card">
      <div class="inv-head">
        <div class="inv-name">${esc(inv.name)}</div>
        <div class="inv-total">${eur(inv.total)}</div>
      </div>
      <div class="inv-lines">${lines}</div>
      <div class="inv-meta">offen seit ${sinceStr}</div>
      <button class="btn green" data-act="pay" data-name="${esc(inv.name)}">✓ Bezahlt</button>
    </div>`;
  }).join('');

  v.innerHTML = `<div class="section">
    <h2>Offene Rechnungen</h2>
    <div class="status info">Gesamt offen: <b>${eur(openInvoiceTotal())}</b> · ${list.length} Rechnung(en)</div>
    ${cards}
    <p class="hint">„Bezahlt" verbucht die Rechnung endgültig. Bis dahin taucht sie als <b>Offen</b> im Excel-Reiter
    „Verkäufe" und im Reiter „Offene Rechnungen" auf. Der Bestand wurde bereits beim Aufschreiben reduziert.</p>
  </div>`;
}

/* ---------- Modal: Rechnung auswählen / neu anlegen ------------------- */
function openInvoiceModal() {
  if (cartCount() === 0) return;
  const open = openInvoices();
  const existing = open.map(inv =>
    `<button class="inv-pick" data-act="inv-pick" data-name="${esc(inv.name)}">
      <span>${esc(inv.name)}</span><span class="num">${eur(inv.total)}</span></button>`
  ).join('');

  const overlay = document.createElement('div');
  overlay.id = 'modal';
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `<div class="modal-box">
    <h3>Auf welche Rechnung?</h3>
    <div class="modal-total">Aktueller Warenkorb: <b>${eur(cartTotal())}</b></div>
    ${open.length ? `<div class="modal-label">Bestehende Rechnung:</div><div class="inv-picklist">${existing}</div><div class="modal-or">oder neue Rechnung</div>` : ''}
    <input id="invNameInput" type="text" placeholder="Name der Rechnung (z.B. Tisch 3, Herr Müller)" autocomplete="off">
    <div class="modal-actions">
      <button class="btn gray" data-act="inv-cancel">Abbrechen</button>
      <button class="btn primary" data-act="inv-new">Rechnung anlegen</button>
    </div>
  </div>`;
  document.body.appendChild(overlay);
  const input = document.getElementById('invNameInput');
  setTimeout(() => input && input.focus(), 50);
  input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); submitNewInvoice(); } });
  overlay.addEventListener('click', e => { if (e.target === overlay) closeModal(); });
}
function closeModal() {
  const m = document.getElementById('modal');
  if (m) m.remove();
}
function submitNewInvoice() {
  const input = document.getElementById('invNameInput');
  const name = input ? input.value.trim() : '';
  if (!name) { if (input) input.focus(); return; }
  closeModal();
  addToInvoice(name);
}

/* ---------- Excel / Einstellungen ------------------------------------- */
function renderExcel() {
  const v = viewEl();
  const fsaSupported = ('showSaveFilePicker' in window);
  let connectBlock = '';
  if (fsaSupported) {
    if (fileHandle) {
      connectBlock = `<div class="status ok">🟢 Verbunden mit Datei: <b>${esc(fileHandle.name)}</b> – wird automatisch gespeichert.</div>
        <button class="btn gray" data-act="disconnect">Verbindung trennen</button>`;
    } else if (pendingHandle) {
      connectBlock = `<div class="status info">Eine Datei wurde zuletzt verbunden (<b>${esc(pendingHandle.name)}</b>).</div>
        <button class="btn primary" data-act="reconnect">🔗 Auto-Speichern fortsetzen</button>`;
    } else {
      connectBlock = `<button class="btn primary" data-act="connect">🔗 Mit Excel-Datei verbinden (Auto-Speichern)</button>
        <p class="hint">Einmal eine .xlsx-Datei auswählen – danach wird sie bei jedem Verkauf automatisch aktualisiert.</p>`;
    }
  } else {
    connectBlock = `<p class="hint">Auto-Speichern direkt in eine Datei wird auf diesem Gerät/Browser nicht unterstützt
      (z.B. am Handy). Nutze hier einfach <b>Exportieren</b>, wann immer du die Excel-Datei brauchst.</p>`;
  }

  const mitarbeiter = state.settings.mitarbeiter || [];
  const empItems = mitarbeiter.map(e => `<div class="emp-item">
    <span>${esc(e)}</span>
    <button class="del-emp-btn" data-act="del-mitarbeiter" data-name="${esc(e)}">✕</button>
  </div>`).join('');

  v.innerHTML = `<div class="section">
    <h2>Excel & Einstellungen</h2>

    <div class="card">
      <h3>📤 Export</h3>
      <button class="btn green" data-act="export-wochenliste">📋 Wochenliste (KW-Format)</button>
      <button class="btn green" data-act="export">📊 Excel (.xlsx, berechnet)</button>
      <button class="btn gray" data-act="pdf">📄 PDF-Bericht</button>
      <div class="btn-row">
        <button class="btn gray" data-act="csv-sales">CSV: Verkäufe</button>
        <button class="btn gray" data-act="csv-products">CSV: Produkte</button>
      </div>
      <p class="hint"><b>Wochenliste</b> erzeugt die wöchentliche Kassenliste im KW-Format mit Mitarbeiter-Spalten,
      Tages-Mengen und automatischen Summen – passend zur Vorlage. Excel enthält vier weitere Reiter:
      Produkte, Nachbestellung, Verkäufe und Offene Rechnungen. Alle Exporte funktionieren <b>offline</b>.</p>
    </div>

    <div class="card">
      <h3>👷 Mitarbeiter</h3>
      ${mitarbeiter.length ? `<div class="emp-list">${empItems}</div>` : '<p class="muted">Noch keine Mitarbeiter angelegt.</p>'}
      <div class="emp-add-row">
        <input id="mitarbeiterInput" type="text" placeholder="Name eingeben" autocomplete="off">
        <button class="btn primary" data-act="add-mitarbeiter">＋ Hinzufügen</button>
      </div>
      <p class="hint">Mitarbeiter erscheinen als Spaltengruppen in der Wochenliste. In der <b>Kasse</b> kannst du
      auswählen, wer gerade arbeitet – jeder Verkauf wird diesem Mitarbeiter zugeordnet.</p>
    </div>

    <div class="card">
      <h3>📥 Import</h3>
      <button class="btn gray" data-act="import">📥 Excel/CSV importieren (Produkte laden)</button>
      <button class="btn gray" data-act="template">📄 Leere Vorlage herunterladen</button>
      ${connectBlock}
      <p class="hint">Beim Import werden Produktname, Preis, Bestand und Mindestbestand automatisch aus deiner Datei erkannt.</p>
    </div>

    <div class="card">
      <h3>🏪 Name</h3>
      <div class="field">
        <label>Name (oben angezeigt)</label>
        <input data-setting="shopName" value="${esc(state.settings.shopName || '')}" placeholder="z.B. Kiosk am Markt">
      </div>
    </div>

    <div class="card">
      <h3>📈 Übersicht</h3>
      <p class="muted">Produkte: <b>${state.products.length}</b> · Buchungen: <b>${state.sales.length}</b> · Umsatz gesamt: <b>${eur(state.sales.reduce((s, x) => s + (x.total || 0), 0))}</b></p>
      <p class="muted">Offene Rechnungen: <b>${openInvoiceCount()}</b> · Offener Betrag: <b>${eur(openInvoiceTotal())}</b></p>
    </div>

    <div class="card">
      <h3>🧹 Zurücksetzen</h3>
      <button class="btn gray" data-act="clearsales">Verkaufsliste leeren (Tag abschließen)</button>
      <p class="hint">Löscht nur das Verkaufs-Protokoll (Reiter „Verkäufe"). Produkte, Preise und Bestände bleiben. Vorher am besten exportieren.</p>
      <button class="btn danger" data-act="resetall">⚠ Alle Daten zurücksetzen</button>
    </div>
  </div>`;
}

/* ---------- Toast ----------------------------------------------------- */
let toastTimer = null;
function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
}

/* =========================================================================
   AKTIONEN
   ========================================================================= */
function plus(id) {
  const p = getProduct(id); if (!p) return;
  state.cart[id] = (state.cart[id] || 0) + 1;
  saveState(); updateTile(id); updateCheckoutBar(); updateTopbar();
}
function minus(id) {
  if (!state.cart[id]) return;
  state.cart[id] -= 1;
  if (state.cart[id] <= 0) delete state.cart[id];
  saveState(); updateTile(id); updateCheckoutBar(); updateTopbar();
}
function clearCart() {
  state.cart = {}; saveState(); renderKasse(); updateTopbar();
}
function checkout() {
  const items = [];
  for (const id in state.cart) {
    const q = state.cart[id]; if (!q || q <= 0) continue;
    const p = getProduct(id); if (!p) continue;
    items.push({ id, name: p.name, price: p.price, qty: q });
    p.stock = (p.stock || 0) - q;
    p.soldTotal = (p.soldTotal || 0) + q;
  }
  if (items.length === 0) return;
  const total = items.reduce((s, i) => s + i.qty * i.price, 0);
  state.sales.push({ ts: new Date().toISOString(), items, total, invoice: null, paid: true, employee: state.settings.aktiverMitarbeiter || '' });
  state.cart = {};
  saveState();
  renderCurrent();
  toast('✓ Verkauf gespeichert: ' + eur(total));
}

/* ---------- Rechnungen (Deckel/Tabs) ---------------------------------- */
// Aktuellen Warenkorb auf eine benannte Rechnung schreiben (Ware geht raus -> Bestand runter)
function addToInvoice(name) {
  name = (name || '').trim();
  if (!name) return;
  const items = [];
  for (const id in state.cart) {
    const q = state.cart[id]; if (!q || q <= 0) continue;
    const p = getProduct(id); if (!p) continue;
    items.push({ id, name: p.name, price: p.price, qty: q });
    p.stock = (p.stock || 0) - q;
    p.soldTotal = (p.soldTotal || 0) + q;
  }
  if (items.length === 0) return;
  const total = items.reduce((s, i) => s + i.qty * i.price, 0);
  state.sales.push({ ts: new Date().toISOString(), items, total, invoice: name, paid: false, employee: state.settings.aktiverMitarbeiter || '' });
  state.cart = {};
  saveState();
  renderCurrent();
  toast('🧾 Auf Rechnung „' + name + '": ' + eur(total));
}

// Offene Rechnungen, gruppiert nach Name, mit zusammengefassten Positionen
function openInvoices() {
  const map = new Map();
  state.sales.forEach(s => {
    if (!s.invoice || s.paid) return;
    let e = map.get(s.invoice);
    if (!e) { e = { name: s.invoice, total: 0, firstTs: s.ts, lastTs: s.ts, lines: new Map() }; map.set(s.invoice, e); }
    e.total += s.total;
    if (s.ts < e.firstTs) e.firstTs = s.ts;
    if (s.ts > e.lastTs) e.lastTs = s.ts;
    s.items.forEach(it => {
      const key = it.name + '@' + it.price;
      const ln = e.lines.get(key) || { name: it.name, price: it.price, qty: 0 };
      ln.qty += it.qty;
      e.lines.set(key, ln);
    });
  });
  return [...map.values()].map(e => ({
    name: e.name, total: e.total, firstTs: e.firstTs, lastTs: e.lastTs,
    items: [...e.lines.values()]
  })).sort((a, b) => a.firstTs < b.firstTs ? -1 : 1);
}

// Rechnung als bezahlt markieren (alle offenen Posten dieses Namens)
function payInvoice(name) {
  const inv = openInvoices().find(i => i.name === name);
  if (!inv) return;
  if (!confirm('Rechnung „' + name + '" über ' + eur(inv.total) + ' als BEZAHLT markieren?')) return;
  const now = new Date().toISOString();
  state.sales.forEach(s => { if (s.invoice === name && !s.paid) { s.paid = true; s.paidTs = now; } });
  saveState();
  renderCurrent();
  toast('✓ Rechnung „' + name + '" bezahlt');
}

function openInvoiceCount() { return openInvoices().length; }
function openInvoiceTotal() { return openInvoices().reduce((s, i) => s + i.total, 0); }

function addProduct() {
  const p = { id: uid(), name: '', price: 0, stock: 0, minStock: 0, soldTotal: 0, mitarbeiterVerzehr: false };
  state.products.push(p);
  saveState(); renderProdukte();
  const el = document.querySelector(`.prow[data-id="${p.id}"] .pf-name`);
  if (el) el.focus();
}
function delProduct(id) {
  const p = getProduct(id);
  if (!confirm('Produkt "' + (p ? p.name || 'unbenannt' : '') + '" wirklich löschen?')) return;
  state.products = state.products.filter(x => x.id !== id);
  delete state.cart[id];
  saveState(); renderProdukte(); updateTopbar(); updateReorderBadge();
}

function clearSales() {
  if (!confirm('Verkaufs-Protokoll leeren? (Produkte und Bestände bleiben erhalten.)')) return;
  state.sales = [];
  saveState(); renderExcel();
  toast('Verkaufsliste geleert');
}
function resetAll() {
  if (!confirm('ALLE Daten löschen (Produkte, Bestände, Verkäufe)? Das kann nicht rückgängig gemacht werden.')) return;
  state = blankState();
  saveState(); renderCurrent();
  toast('Alles zurückgesetzt');
}

/* =========================================================================
   EXCEL  (mit SheetJS)
   ========================================================================= */
function buildWorkbook() {
  const wb = XLSX.utils.book_new();
  const moneyFmt = '#,##0.00 €';

  /* --- Produkte --- */
  const head = ['Produkt', 'Preis', 'Bestand', 'Mindestbestand', 'Verkauft gesamt', 'Umsatz'];
  const rows = state.products.map(p => [p.name, Number(p.price) || 0, Number(p.stock) || 0, Number(p.minStock) || 0, Number(p.soldTotal) || 0, null]);
  const ws = XLSX.utils.aoa_to_sheet([head, ...rows]);
  const n = rows.length;
  for (let i = 0; i < n; i++) {
    const r = i + 2;
    ws['F' + r] = { t: 'n', f: `B${r}*E${r}`, z: moneyFmt };  // Umsatz = Preis × Verkauft
    if (ws['B' + r]) ws['B' + r].z = moneyFmt;
  }
  const totalR = n + 2;
  ws['A' + totalR] = { t: 's', v: 'Summe' };
  if (n > 0) {
    ws['E' + totalR] = { t: 'n', f: `SUM(E2:E${totalR - 1})` };
    ws['F' + totalR] = { t: 'n', f: `SUM(F2:F${totalR - 1})`, z: moneyFmt };
  }
  ws['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: totalR - 1, c: 5 } });
  ws['!cols'] = [{ wch: 26 }, { wch: 12 }, { wch: 10 }, { wch: 15 }, { wch: 15 }, { wch: 13 }];
  XLSX.utils.book_append_sheet(wb, ws, 'Produkte');

  /* --- Nachbestellung --- */
  const rl = reorderList();
  const head2 = ['Produkt', 'Bestand', 'Mindestbestand', 'Nachbestellen (Vorschlag)', 'Preis'];
  const rows2 = rl.map(({ p, sugg }) => [p.name, Number(p.stock) || 0, Number(p.minStock) || 0, sugg, Number(p.price) || 0]);
  const ws2 = XLSX.utils.aoa_to_sheet([head2, ...(rows2.length ? rows2 : [['— derzeit nichts nachzubestellen —', '', '', '', '']])]);
  for (let i = 0; i < rows2.length; i++) { const r = i + 2; if (ws2['E' + r]) ws2['E' + r].z = moneyFmt; }
  ws2['!cols'] = [{ wch: 30 }, { wch: 10 }, { wch: 15 }, { wch: 22 }, { wch: 12 }];
  XLSX.utils.book_append_sheet(wb, ws2, 'Nachbestellung');

  /* --- Verkäufe --- */
  const head3 = ['Datum / Uhrzeit', 'Produkt', 'Menge', 'Einzelpreis', 'Summe', 'Rechnung', 'Status'];
  const lines = [];
  state.sales.forEach(s => {
    const dt = new Date(s.ts);
    const dstr = isNaN(dt) ? s.ts : dt.toLocaleString('de-DE');
    const inv = s.invoice ? s.invoice : 'Barverkauf';
    const status = s.invoice ? (s.paid ? 'Bezahlt' : 'Offen') : 'Bezahlt';
    s.items.forEach(it => lines.push([dstr, it.name, Number(it.qty) || 0, Number(it.price) || 0, null, inv, status]));
  });
  const ws3 = XLSX.utils.aoa_to_sheet([head3, ...(lines.length ? lines : [['—', '', '', '', '', '', '']])]);
  for (let i = 0; i < lines.length; i++) {
    const r = i + 2;
    ws3['E' + r] = { t: 'n', f: `C${r}*D${r}`, z: moneyFmt };
    if (ws3['D' + r]) ws3['D' + r].z = moneyFmt;
  }
  if (lines.length) {
    const tr = lines.length + 2;
    ws3['A' + tr] = { t: 's', v: 'Gesamt' };
    ws3['E' + tr] = { t: 'n', f: `SUM(E2:E${tr - 1})`, z: moneyFmt };
    ws3['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: tr - 1, c: 6 } });
  }
  ws3['!cols'] = [{ wch: 20 }, { wch: 26 }, { wch: 8 }, { wch: 12 }, { wch: 12 }, { wch: 20 }, { wch: 10 }];
  XLSX.utils.book_append_sheet(wb, ws3, 'Verkäufe');

  /* --- Offene Rechnungen --- */
  const inv = openInvoices();
  const head4 = ['Rechnung', 'Positionen', 'Summe'];
  const rows4 = inv.map(x => [
    x.name,
    x.items.map(it => it.qty + '× ' + it.name).join(', '),
    Number(x.total) || 0
  ]);
  const ws4 = XLSX.utils.aoa_to_sheet([head4, ...(rows4.length ? rows4 : [['— keine offenen Rechnungen —', '', '']])]);
  for (let i = 0; i < rows4.length; i++) { const r = i + 2; if (ws4['C' + r]) ws4['C' + r].z = moneyFmt; }
  if (rows4.length) {
    const tr = rows4.length + 2;
    ws4['A' + tr] = { t: 's', v: 'Gesamt offen' };
    ws4['C' + tr] = { t: 'n', f: `SUM(C2:C${tr - 1})`, z: moneyFmt };
    ws4['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: tr - 1, c: 2 } });
  }
  ws4['!cols'] = [{ wch: 22 }, { wch: 50 }, { wch: 13 }];
  XLSX.utils.book_append_sheet(wb, ws4, 'Offene Rechnungen');

  return wb;
}

function exportExcel() {
  try {
    const wb = buildWorkbook();
    const d = new Date();
    const name = `Kiosk-Kasse_${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}.xlsx`;
    XLSX.writeFile(wb, name);
    toast('Excel-Datei erstellt');
  } catch (e) { alert('Export fehlgeschlagen: ' + e.message); }
}

/* =========================================================================
   WOCHENLISTE (Kassenliste im KW-Format)
   ========================================================================= */
function getWeekNumber(d) {
  const date = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  date.setUTCDate(date.getUTCDate() + 4 - (date.getUTCDay() || 7));
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  return Math.ceil(((date - yearStart) / 86400000 + 1) / 7);
}

function getWeekMonday(d) {
  const date = new Date(d);
  const day = date.getDay();
  date.setDate(date.getDate() - (day === 0 ? 6 : day - 1));
  date.setHours(0, 0, 0, 0);
  return date;
}

function buildWochenliste() {
  const wb = XLSX.utils.book_new();
  const moneyFmt = '#,##0.00 €';

  const now = new Date();
  const monday = getWeekMonday(now);
  const kw = getWeekNumber(monday);

  const days = Array.from({ length: 7 }, (_, i) => {
    const d = new Date(monday);
    d.setDate(monday.getDate() + i);
    return d;
  });
  const fmtDay = d => `${d.getDate()}/${d.getMonth() + 1}/${String(d.getFullYear()).slice(2)}`;

  const employees = (state.settings.mitarbeiter || []).filter(e => e.trim());
  if (employees.length === 0) employees.push('Mitarbeiter');

  const numDays = 7;
  const numEmp = employees.length;

  const regular = state.products.filter(p => !p.mitarbeiterVerzehr);
  const mv = state.products.filter(p => p.mitarbeiterVerzehr);

  // Verkaufs-Lookup: employee -> dayIndex(0=Mo) -> productName -> qty
  const monday0 = monday.getTime();
  const weekEnd0 = monday0 + 7 * 86400000;
  const lookup = {};
  employees.forEach(emp => { lookup[emp] = {}; });

  state.sales.forEach(sale => {
    const t = new Date(sale.ts).getTime();
    if (isNaN(t) || t < monday0 || t >= weekEnd0) return;
    const emp = sale.employee || '';
    if (!lookup[emp]) return;
    const di = Math.floor((t - monday0) / 86400000);
    if (di < 0 || di > 6) return;
    if (!lookup[emp][di]) lookup[emp][di] = {};
    sale.items.forEach(item => {
      lookup[emp][di][item.name] = (lookup[emp][di][item.name] || 0) + item.qty;
    });
  });

  const getQty = (emp, di, name) => (lookup[emp] && lookup[emp][di] && lookup[emp][di][name]) || 0;

  const totalCols = 2 + numEmp * numDays * 2;
  const empty = n => Array.from({ length: n }, () => '');

  // Zeile 0: Kopfzeile mit Mitarbeiter-Namen
  const row0 = empty(totalCols);
  row0[0] = 'Kalenderwoche';
  employees.forEach((emp, e) => { row0[2 + e * numDays * 2] = emp; });

  // Zeile 1: KW, Datum, Tagesdaten
  const row1 = empty(totalCols);
  row1[0] = kw; row1[1] = 'Datum ->';
  employees.forEach((emp, e) => {
    days.forEach((d, di) => { row1[2 + e * numDays * 2 + di * 2] = fmtDay(d); });
  });

  // Zeile 2: Preis-Kopf, Menge/Summe-Köpfe
  const row2 = empty(totalCols);
  row2[1] = 'Preis';
  employees.forEach((emp, e) => {
    days.forEach((d, di) => {
      row2[2 + e * numDays * 2 + di * 2] = 'Menge';
      row2[2 + e * numDays * 2 + di * 2 + 1] = 'Summe';
    });
  });

  const HEADER_ROWS = 3;

  // Reguläre Produktzeilen
  const regRows = regular.map(p => {
    const row = empty(totalCols);
    row[0] = p.name; row[1] = Number(p.price) || 0;
    employees.forEach((emp, e) => {
      days.forEach((d, di) => { row[2 + e * numDays * 2 + di * 2] = getQty(emp, di, p.name); });
    });
    return row;
  });

  // Mitarbeiter-Verzehr Header
  const mvHeaderRow = empty(totalCols);
  mvHeaderRow[0] = 'Mitarbeiter-Verzehr';

  const mvStart = HEADER_ROWS + regular.length + 1;

  // Mitarbeiter-Verzehr Produktzeilen
  const mvRows = mv.map(p => {
    const row = empty(totalCols);
    row[0] = p.name; row[1] = Number(p.price) || 0;
    employees.forEach((emp, e) => {
      days.forEach((d, di) => { row[2 + e * numDays * 2 + di * 2] = getQty(emp, di, p.name); });
    });
    return row;
  });

  // Öffnungszeit-Zeile (Tagesgesamtumsatz)
  const oeffRow = empty(totalCols);
  oeffRow[0] = 'Öffnungszeit in Stunden'; oeffRow[1] = 'xxxxxxxxxx';
  const oeffRowIdx = mvStart + mv.length;

  const aoa = [row0, row1, row2, ...regRows, mvHeaderRow, ...mvRows, oeffRow];
  const ws = XLSX.utils.aoa_to_sheet(aoa);

  // Formeln und Preisformat für alle Produktsektionen
  [
    { products: regular, rowStart: HEADER_ROWS },
    { products: mv, rowStart: mvStart }
  ].forEach(({ products, rowStart }) => {
    products.forEach((p, pi) => {
      const excelRow = rowStart + pi + 1;
      const priceAddr = XLSX.utils.encode_cell({ r: rowStart + pi, c: 1 });
      if (ws[priceAddr]) ws[priceAddr].z = moneyFmt;
      employees.forEach((emp, e) => {
        days.forEach((d, di) => {
          const mc = 2 + e * numDays * 2 + di * 2;
          const sc = mc + 1;
          ws[XLSX.utils.encode_col(sc) + excelRow] = {
            t: 'n', f: `${XLSX.utils.encode_col(mc)}${excelRow}*$B${excelRow}`, z: moneyFmt
          };
        });
      });
    });
  });

  // Öffnungszeit-Formeln (Summe aller Summe-Spalten pro Tag pro Mitarbeiter)
  const oeffExcelRow = oeffRowIdx + 1;
  employees.forEach((emp, e) => {
    days.forEach((d, di) => {
      const sc = 2 + e * numDays * 2 + di * 2 + 1;
      const sl = XLSX.utils.encode_col(sc);
      const parts = [];
      if (regular.length > 0) parts.push(`${sl}${HEADER_ROWS + 1}:${sl}${HEADER_ROWS + regular.length}`);
      if (mv.length > 0) parts.push(`${sl}${mvStart + 1}:${sl}${mvStart + mv.length}`);
      if (parts.length) ws[sl + oeffExcelRow] = { t: 'n', f: `SUM(${parts.join(',')})`, z: moneyFmt };
    });
  });

  ws['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: oeffRowIdx, c: totalCols - 1 } });

  // Zell-Zusammenführungen
  const merges = [];
  employees.forEach((emp, e) => {
    const sc = 2 + e * numDays * 2;
    merges.push({ s: { r: 0, c: sc }, e: { r: 0, c: sc + numDays * 2 - 1 } });
    days.forEach((d, di) => {
      const dc = sc + di * 2;
      merges.push({ s: { r: 1, c: dc }, e: { r: 1, c: dc + 1 } });
    });
  });
  ws['!merges'] = merges;

  // Spaltenbreiten
  const cols = [{ wch: 32 }, { wch: 14 }];
  for (let i = 0; i < numEmp * numDays; i++) { cols.push({ wch: 7 }); cols.push({ wch: 13 }); }
  ws['!cols'] = cols;

  XLSX.utils.book_append_sheet(wb, ws, `KW ${kw}`);
  return wb;
}

function exportWochenliste() {
  try {
    const wb = buildWochenliste();
    const sheetName = wb.SheetNames[0];
    XLSX.writeFile(wb, `Kassenliste_${sheetName.replace(' ', '')}_${new Date().getFullYear()}.xlsx`);
    toast('Wochenliste erstellt');
  } catch (e) { alert('Export fehlgeschlagen: ' + e.message); }
}

/* ---------- Mitarbeiter verwalten ---------------------------------------- */
function addMitarbeiter() {
  const inp = document.getElementById('mitarbeiterInput');
  if (!inp) return;
  const name = inp.value.trim();
  if (!name) { inp.focus(); return; }
  if ((state.settings.mitarbeiter || []).includes(name)) { toast('Name bereits vorhanden'); return; }
  state.settings.mitarbeiter = [...(state.settings.mitarbeiter || []), name];
  inp.value = '';
  saveState(); renderExcel();
  toast('„' + name + '" hinzugefügt');
}

function delMitarbeiter(name) {
  state.settings.mitarbeiter = (state.settings.mitarbeiter || []).filter(m => m !== name);
  if (state.settings.aktiverMitarbeiter === name) state.settings.aktiverMitarbeiter = '';
  saveState(); renderExcel();
}

function downloadTemplate() {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ['Produkt', 'Preis', 'Bestand', 'Mindestbestand'],
    ['Cola 0,33l', 1.5, 24, 6],
    ['Wasser 0,5l', 1.0, 30, 6],
    ['Schokoriegel', 1.2, 40, 10]
  ]);
  ws['!cols'] = [{ wch: 26 }, { wch: 12 }, { wch: 10 }, { wch: 15 }];
  XLSX.utils.book_append_sheet(wb, ws, 'Produkte');
  XLSX.writeFile(wb, 'Kiosk-Vorlage.xlsx');
  toast('Vorlage heruntergeladen');
}

/* ---------- CSV-Export ------------------------------------------------- */
function csvCell(v) { let s = String(v == null ? '' : v); if (/[";\n]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"'; return s; }
function comma(n) { return (Number(n) || 0).toFixed(2).replace('.', ','); }
function dateStamp() { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 200);
}

function exportSalesCSV() {
  const rows = [['Datum/Uhrzeit', 'Produkt', 'Menge', 'Einzelpreis', 'Summe', 'Rechnung', 'Status']];
  state.sales.forEach(s => {
    const dt = new Date(s.ts); const dstr = isNaN(dt) ? s.ts : dt.toLocaleString('de-DE');
    const inv = s.invoice ? s.invoice : 'Barverkauf';
    const status = s.invoice ? (s.paid ? 'Bezahlt' : 'Offen') : 'Bezahlt';
    s.items.forEach(it => rows.push([dstr, it.name, it.qty, comma(it.price), comma(it.qty * it.price), inv, status]));
  });
  const csv = '﻿' + rows.map(r => r.map(csvCell).join(';')).join('\r\n');
  downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `Kiosk-Verkaeufe_${dateStamp()}.csv`);
  toast('CSV (Verkäufe) erstellt');
}

function exportProductsCSV() {
  const rows = [['Produkt', 'Preis', 'Bestand', 'Mindestbestand', 'Verkauft gesamt', 'Umsatz']];
  state.products.forEach(p => rows.push([p.name, comma(p.price), p.stock || 0, p.minStock || 0, p.soldTotal || 0, comma((p.price || 0) * (p.soldTotal || 0))]));
  const csv = '﻿' + rows.map(r => r.map(csvCell).join(';')).join('\r\n');
  downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `Kiosk-Produkte_${dateStamp()}.csv`);
  toast('CSV (Produkte) erstellt');
}

/* ---------- PDF-Export (jsPDF + autotable) ---------------------------- */
function exportPDF() {
  try {
    if (!window.jspdf || !window.jspdf.jsPDF) { alert('PDF-Bibliothek nicht geladen.'); return; }
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ unit: 'pt', format: 'a4' });
    const M = 40; let y = 50;
    doc.setFontSize(16); doc.text(state.settings.shopName || 'Kiosk', M, y); y += 18;
    doc.setFontSize(10); doc.setTextColor(120);
    doc.text('Bericht – ' + new Date().toLocaleString('de-DE'), M, y);
    doc.setTextColor(0); y += 8;

    const prodBody = state.products.map(p => [p.name, eur(p.price), String(p.stock || 0), String(p.minStock || 0), String(p.soldTotal || 0), eur((p.price || 0) * (p.soldTotal || 0))]);
    doc.autoTable({ startY: y + 8, head: [['Produkt', 'Preis', 'Bestand', 'Mindest', 'Verkauft', 'Umsatz']], body: prodBody.length ? prodBody : [['—', '', '', '', '', '']], styles: { fontSize: 9 }, headStyles: { fillColor: [14, 165, 233] }, margin: { left: M, right: M } });
    y = doc.lastAutoTable.finalY + 22;

    const rl = reorderList();
    doc.setFontSize(12); doc.text('Nachbestellung', M, y);
    const rlBody = rl.map(o => [o.p.name, String(o.p.stock || 0), String(o.p.minStock || 0), String(o.sugg)]);
    doc.autoTable({ startY: y + 8, head: [['Produkt', 'Bestand', 'Mindest', 'Nachbestellen']], body: rlBody.length ? rlBody : [['— nichts nachzubestellen —', '', '', '']], styles: { fontSize: 9 }, headStyles: { fillColor: [217, 119, 6] }, margin: { left: M, right: M } });
    y = doc.lastAutoTable.finalY + 22;

    const inv = openInvoices();
    doc.setFontSize(12); doc.text('Offene Rechnungen', M, y);
    const invBody = inv.map(x => [x.name, x.items.map(it => it.qty + '× ' + it.name).join(', '), eur(x.total)]);
    doc.autoTable({ startY: y + 8, head: [['Rechnung', 'Positionen', 'Summe']], body: invBody.length ? invBody : [['— keine offenen Rechnungen —', '', '']], styles: { fontSize: 9 }, headStyles: { fillColor: [71, 85, 105] }, columnStyles: { 1: { cellWidth: 'auto' } }, margin: { left: M, right: M } });

    doc.save(`Kiosk-Bericht_${dateStamp()}.pdf`);
    toast('PDF-Bericht erstellt');
  } catch (e) { alert('PDF-Export fehlgeschlagen: ' + e.message); }
}

function triggerImport() { document.getElementById('fileInput').click(); }

function handleImportFile(file) {
  const reader = new FileReader();
  reader.onload = e => {
    try {
      const wb = XLSX.read(new Uint8Array(e.target.result), { type: 'array' });
      importWorkbook(wb);
    } catch (err) { alert('Datei konnte nicht gelesen werden: ' + err.message); }
  };
  reader.readAsArrayBuffer(file);
}

function importWorkbook(wb) {
  const sheetName = wb.SheetNames.find(n => /produkt/i.test(n)) || wb.SheetNames[0];
  const ws = wb.Sheets[sheetName];
  if (!ws) { alert('Keine Tabelle gefunden.'); return; }
  const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, blankrows: false, defval: '' });
  if (!aoa.length) { alert('Die Tabelle ist leer.'); return; }

  // Kopfzeile suchen
  let headerIdx = -1;
  for (let i = 0; i < Math.min(aoa.length, 10); i++) {
    const row = aoa[i].map(c => String(c).toLowerCase());
    const hasName = row.some(c => /produkt|name|artikel|bezeichn|ware/.test(c));
    const hasPrice = row.some(c => /preis|price|eur|€|betrag/.test(c));
    if (hasName && hasPrice) { headerIdx = i; break; }
  }

  let nameCol = 0, priceCol = 1, stockCol = -1, minCol = -1, dataStart = 0;
  if (headerIdx > -1) {
    const h = aoa[headerIdx].map(c => String(c).toLowerCase());
    const find = (re) => h.findIndex(c => re.test(c));
    nameCol = find(/produkt|name|artikel|bezeichn|ware/); if (nameCol < 0) nameCol = 0;
    priceCol = find(/preis|price|eur|€|betrag/); if (priceCol < 0) priceCol = 1;
    stockCol = find(/bestand|lager|menge|anzahl|stück|stueck|vorrat/);
    minCol = find(/mindest|melde|minimum|min\.?\s*best/);
    dataStart = headerIdx + 1;
  }

  const imported = [];
  for (let i = dataStart; i < aoa.length; i++) {
    const row = aoa[i];
    const name = String(row[nameCol] == null ? '' : row[nameCol]).trim();
    if (!name) continue;
    if (/^summe|^gesamt|^total/i.test(name)) continue;       // Summenzeilen überspringen
    imported.push({
      id: uid(),
      name,
      price: parseNum(row[priceCol]),
      stock: stockCol > -1 ? parseNum(row[stockCol], true) : 0,
      minStock: minCol > -1 ? parseNum(row[minCol], true) : 0,
      soldTotal: 0,
      mitarbeiterVerzehr: false
    });
  }

  if (!imported.length) { alert('Es konnten keine Produkte erkannt werden.\nErwartet werden Spalten wie "Produkt" und "Preis".'); return; }

  const replace = state.products.length === 0 ||
    confirm(`${imported.length} Produkte gefunden.\n\nOK = vorhandene Produktliste ERSETZEN.\nAbbrechen = an bestehende Liste ANHÄNGEN.`);
  if (replace) { state.products = imported; state.cart = {}; }
  else { state.products = state.products.concat(imported); }

  saveState();
  currentView = 'produkte'; setActiveNav('produkte'); renderCurrent();
  toast(imported.length + ' Produkte importiert');
}

/* =========================================================================
   AUTO-SPEICHERN in Datei  (File System Access API, nur Chrome/Edge am PC)
   ========================================================================= */
let fileHandle = null;     // aktive Verbindung
let pendingHandle = null;  // gespeicherter Handle, Berechtigung muss erneuert werden
let autosaveTimer = null;

function idbOpen() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('kiosk-fs', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function idbSet(k, v) {
  const db = await idbOpen();
  return new Promise((res, rej) => { const t = db.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, k); t.oncomplete = res; t.onerror = () => rej(t.error); });
}
async function idbGet(k) {
  const db = await idbOpen();
  return new Promise((res, rej) => { const t = db.transaction('kv', 'readonly'); const q = t.objectStore('kv').get(k); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
}
async function idbDel(k) {
  const db = await idbOpen();
  return new Promise((res, rej) => { const t = db.transaction('kv', 'readwrite'); t.objectStore('kv').delete(k); t.oncomplete = res; t.onerror = () => rej(t.error); });
}

async function connectFile() {
  try {
    const h = await window.showSaveFilePicker({
      suggestedName: 'Kiosk-Kasse.xlsx',
      types: [{ description: 'Excel', accept: { 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx'] } }]
    });
    fileHandle = h; pendingHandle = null;
    try { await idbSet('handle', h); } catch (e) {}
    await writeToFile();
    renderExcel();
    toast('Datei verbunden – Auto-Speichern aktiv');
  } catch (e) { if (e.name !== 'AbortError') alert('Konnte Datei nicht verbinden: ' + e.message); }
}

async function reconnectFile() {
  if (!pendingHandle) return;
  try {
    const perm = await pendingHandle.requestPermission({ mode: 'readwrite' });
    if (perm === 'granted') {
      fileHandle = pendingHandle; pendingHandle = null;
      await writeToFile();
      renderExcel();
      toast('Auto-Speichern fortgesetzt');
    } else { alert('Zugriff wurde nicht erlaubt.'); }
  } catch (e) { alert('Fehler: ' + e.message); }
}

async function disconnectFile() {
  fileHandle = null;
  try { await idbDel('handle'); } catch (e) {}
  renderExcel();
  toast('Verbindung getrennt');
}

async function writeToFile() {
  if (!fileHandle) return;
  try {
    const perm = await fileHandle.queryPermission({ mode: 'readwrite' });
    if (perm !== 'granted') {
      const req = await fileHandle.requestPermission({ mode: 'readwrite' });
      if (req !== 'granted') return;
    }
    const wb = buildWorkbook();
    const data = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
    const w = await fileHandle.createWritable();
    await w.write(new Blob([data]));
    await w.close();
  } catch (e) { console.warn('Auto-Speichern fehlgeschlagen:', e); }
}

function scheduleAutosave() {
  if (!fileHandle) return;
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(() => { writeToFile(); }, 500);
}

async function restoreHandle() {
  if (!('showSaveFilePicker' in window)) return;
  try {
    const h = await idbGet('handle');
    if (!h) return;
    const perm = await h.queryPermission({ mode: 'readwrite' });
    if (perm === 'granted') { fileHandle = h; await writeToFile(); }
    else { pendingHandle = h; }   // Nutzer muss per Klick erneut bestätigen
    if (currentView === 'excel') renderExcel();
  } catch (e) { /* Handle ungültig */ }
}

/* =========================================================================
   EVENTS
   ========================================================================= */
function setActiveNav(name) {
  document.querySelectorAll('#nav button').forEach(b => b.classList.toggle('active', b.dataset.nav === name));
}

document.addEventListener('click', (e) => {
  const navBtn = e.target.closest('#nav button');
  if (navBtn) { currentView = navBtn.dataset.nav; setActiveNav(currentView); renderCurrent(); return; }

  const el = e.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  const id = el.dataset.id;
  switch (act) {
    case 'plus': plus(id); break;
    case 'minus': minus(id); break;
    case 'clearcart': clearCart(); break;
    case 'checkout': checkout(); break;
    case 'invoice': openInvoiceModal(); break;
    case 'inv-pick': closeModal(); addToInvoice(el.dataset.name); break;
    case 'inv-new': submitNewInvoice(); break;
    case 'inv-cancel': closeModal(); break;
    case 'pay': payInvoice(el.dataset.name); break;
    case 'addproduct': addProduct(); break;
    case 'del': delProduct(id); break;
    case 'export': exportExcel(); break;
    case 'export-wochenliste': exportWochenliste(); break;
    case 'csv-sales': exportSalesCSV(); break;
    case 'csv-products': exportProductsCSV(); break;
    case 'pdf': exportPDF(); break;
    case 'import': triggerImport(); break;
    case 'template': downloadTemplate(); break;
    case 'connect': connectFile(); break;
    case 'reconnect': reconnectFile(); break;
    case 'disconnect': disconnectFile(); break;
    case 'clearsales': clearSales(); break;
    case 'resetall': resetAll(); break;
    case 'set-employee':
      state.settings.aktiverMitarbeiter = el.dataset.name === state.settings.aktiverMitarbeiter ? '' : el.dataset.name;
      saveState(); renderKasse(); break;
    case 'add-mitarbeiter': addMitarbeiter(); break;
    case 'del-mitarbeiter': delMitarbeiter(el.dataset.name); break;
  }
});

// Produkt-Felder (Name/Preis/Bestand/Mindest) – speichern bei Änderung
document.addEventListener('change', (e) => {
  const f = e.target.closest('[data-field]');
  if (f) {
    const p = getProduct(f.dataset.id); if (!p) return;
    const field = f.dataset.field;
    if (field === 'name') p.name = f.value;
    else if (field === 'price') p.price = parseNum(f.value);
    else if (field === 'stock') p.stock = parseNum(f.value, true);
    else if (field === 'minStock') p.minStock = parseNum(f.value, true);
    else if (field === 'mitarbeiterVerzehr') p.mitarbeiterVerzehr = f.checked;
    saveState(); updateTopbar(); updateReorderBadge();
    return;
  }
  const s = e.target.closest('[data-setting]');
  if (s) {
    state.settings[s.dataset.setting] = s.value;
    saveState(); updateTopbar();
    return;
  }
  if (e.target.id === 'fileInput' && e.target.files && e.target.files[0]) {
    handleImportFile(e.target.files[0]);
    e.target.value = '';
  }
});

// Enter-Taste im Mitarbeiter-Eingabefeld
document.addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target.id === 'mitarbeiterInput') { e.preventDefault(); addMitarbeiter(); }
});

// Daten sichern, wenn die App in den Hintergrund geht oder geschlossen wird
window.addEventListener('pagehide', flushNow);
window.addEventListener('beforeunload', flushNow);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushNow(); });

/* =========================================================================
   START
   ========================================================================= */
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

(async function boot() {
  try { state = await loadStateFromDB(); }
  catch (e) { state = mergeState(null); }
  renderCurrent();
  requestPersistentStorage();
  restoreHandle();
})();
