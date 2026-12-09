'use strict';

const AIO_BROKER = 'wss://io.adafruit.com:443/mqtt';

let mqttClient  = null;
let isConnected = false;
let TOPIC_DATA   = null;
let TOPIC_ACK    = null;
let TOPIC_STATUS = null;
let TOPIC_PLOTCMD    = null;
let TOPIC_PLOTSTATUS = null;
let _plotListener = null;   // function(payload) of the open plot page
let _axidrawOnline = null;

let _ackHandler = null; // { resolve, reject, timer }

// ── Credentials ───────────────────────────────────────────────────────────────

function getCredentials() {
    const username = localStorage.getItem('aio_username');
    const key      = localStorage.getItem('aio_key');
    if (username && key) return { username, key };
    return null;
}

function saveCredentials(username, key) {
    localStorage.setItem('aio_username', username.trim());
    localStorage.setItem('aio_key', key.trim());
}

function buildTopics(username) {
    TOPIC_DATA   = `${username}/feeds/easylabelprivate.data`;
    TOPIC_ACK    = `${username}/feeds/easylabelprivate.ack`;
    TOPIC_STATUS = `${username}/feeds/easylabelprivate.status`;
    TOPIC_PLOTCMD    = `${username}/feeds/easylabelprivate.plotcmd`;
    TOPIC_PLOTSTATUS = `${username}/feeds/easylabelprivate.plotstatus`;
}

// ── Date helpers ──────────────────────────────────────────────────────────────

function isoDate(offsetDays = 0) {
    const d = new Date();
    d.setDate(d.getDate() + offsetDays);
    return d.toISOString().split('T')[0];
}

// ── Label type configuration ──────────────────────────────────────────────────

// 1–4 line landscape labels share one Pi label type ('landscape')
function landscapeLabel(count) {
    const ids = Array.from({ length: count }, (_, i) => `line${i + 1}`);
    return {
        title: count === 1 ? '1 Zeile' : `${count} Zeilen`,
        fields: [
            ...ids.map((id, i) => ({
                id, label: `Zeile ${i + 1}`, type: 'text',
                required: true, maxLength: 100,
            })),
            {
                id: 'bold_first', label: '1. Zeile fett', type: 'select', printOnly: true,
                options: [
                    { value: 'no',  label: 'Nein' },
                    { value: 'yes', label: 'Ja' },
                ],
                defaultValue: 'no',
            },
        ],
        buildPayload: (f) => ({
            label_type: 'landscape',
            data: { lines: ids.map(id => f[id].trim()), bold_first: f.bold_first },
        }),
    };
}

// Options of the AxiDraw pen plotter, shown on every label page except QR-Code when «Stiftplotter» is chosen
const PLOT_FORMAT_FIELD = {
    id: 'plot_format', label: 'Papierformat', type: 'select',
    options: [
        { value: 'adress',    label: 'Adressetikett 74 × 52 mm' },
        { value: 'halbe',     label: 'Halbe Postkarte 148 × 52 mm' },
        { value: 'postkarte', label: 'Postkarte 148 × 105 mm' },
    ],
    defaultValue: 'adress',
};
const PLOT_FONT_FIELD = {
    id: 'plot_font', label: 'Schrift', type: 'select',
    options: [
        { value: 'hand', label: 'Handschrift' },
        { value: 'norm', label: 'Normschrift (ISO 3098)' },
    ],
    defaultValue: 'hand',
};
const PLOT_SIZE_FIELD = {
    id: 'plot_fontsize', label: 'Schriftgrösse', type: 'select',
    options: [
        { value: 'var', label: 'var (so gross wie möglich)' },
        { value: '3',   label: '3 mm' },
        { value: '4',   label: '4 mm' },
        { value: '5',   label: '5 mm' },
        { value: '6',   label: '6 mm' },
    ],
    defaultValue: 'var',
};
const PLOT_COPIES_FIELD = {
    id: 'plot_copies', label: 'Anzahl Kopien', type: 'number',
    required: true, min: 1, max: 20, defaultValue: '1',
};

const PLOT_FIELDS = [PLOT_FORMAT_FIELD, PLOT_FONT_FIELD, PLOT_SIZE_FIELD, PLOT_COPIES_FIELD];

const LABEL_TYPES = {
    line1: landscapeLabel(1),
    line2: landscapeLabel(2),
    line3: landscapeLabel(3),
    line4: landscapeLabel(4),

    freetext: {
        title: 'Freitext',
        fields: [
            {
                id: 'text', label: 'Text', type: 'textarea',
                required: true, maxLength: 500,
                printHint: 'Die erste Zeile wird als Titel gedruckt (größer und fett).',
            },
            {
                id: 'copies', label: 'Anzahl Kopien', type: 'number', printOnly: true,
                min: 1, max: 99, defaultValue: '1',
            },
        ],
        buildPayload: (f) => ({
            label_type: 'freetext',
            data: { text: f.text.trim(), copies: Math.max(1, parseInt(f.copies) || 1) },
        }),
    },

    qrcode: {
        title: 'QR-Code',
        printerOnly: true,      // a QR code cannot be plotted
        fields: [
            {
                id: 'content', label: 'Inhalt / URL', type: 'text',
                required: true, maxLength: 500,
                placeholder: 'https://example.com',
            },
            {
                id: 'comment', label: 'Kommentar (optional)', type: 'text',
                maxLength: 50, placeholder: 'Wiki-Artikel',
            },
        ],
        buildPayload: (f) => ({
            label_type: 'qrcode',
            data: {
                content: f.content.trim(),
                ...(f.comment.trim() && { comment: f.comment.trim() }),
            },
        }),
    },

    filament: {
        title: 'Filament',
        fields: [
            {
                id: 'filament_type', label: 'Filament-Typ', type: 'text',
                required: true, maxLength: 100,
                placeholder: 'PLA 1.75mm Black',
                list: ['PLA', 'PETG', 'PETG-Carb', 'ASA', 'Flex', 'PVB'],
            },
            {
                id: 'opened', label: 'Geöffnet am', type: 'date',
                required: true, defaultValue: isoDate(),
            },
        ],
        buildPayload: (f) => ({
            label_type: 'filament',
            data: { filament_type: f.filament_type.trim(), opened: f.opened },
        }),
    },

    address: {
        title: 'Empfänger',
        fields: [
            {
                id: 'company', label: 'Firma (optional)', type: 'text',
                maxLength: 100, placeholder: 'Migros',
            },
            {
                id: 'name', label: 'Name (optional)', type: 'text',
                maxLength: 100, placeholder: 'Max Mustermann',
            },
            {
                id: 'street', label: 'Strasse', type: 'text',
                required: true, maxLength: 100, placeholder: 'Migrosweg 2',
            },
            {
                id: 'zip', label: 'PLZ', type: 'text',
                required: true, maxLength: 20, placeholder: 'CH-8000',
            },
            {
                id: 'city', label: 'Ort', type: 'text',
                required: true, maxLength: 100, placeholder: 'Zürich',
            },
            {
                id: 'size', label: 'Grösse', type: 'select', printOnly: true,
                options: [
                    { value: 'small', label: 'Klein' },
                    { value: 'large', label: 'Gross (quer, doppelt)' },
                ],
                defaultValue: 'small',
            },
            {
                id: 'includesender', label: 'Absenderzeile', type: 'select', printOnly: true,
                options: [
                    { value: 'yes', label: 'Ja' },
                    { value: 'no',  label: 'Nein' },
                ],
                defaultValue: 'yes',
            },
        ],
        buildPayload: (f) => ({
            label_type: 'address',
            data: {
                ...(f.company.trim() && { company: f.company.trim() }),
                ...(f.name.trim()    && { name:    f.name.trim() }),
                street:        f.street.trim(),
                zip:           f.zip.trim(),
                city:          f.city.trim(),
                size:          f.size || 'small',
                includesender: f.includesender || 'yes',
            },
        }),
    },

    senderlabel: {
        title: 'Absender',
        fields: [
            {
                id: 'first', label: 'Vorname', type: 'text',
                required: true, maxLength: 50, placeholder: 'Bernd',
            },
        ],
        buildPayload: (f) => ({
            label_type: 'senderlabel',
            data: { first: f.first.trim() },
        }),
    },

    eigentum: {
        title: 'Eigentum',
        fields: [
            {
                id: 'first', label: 'Vorname', type: 'text',
                required: true, maxLength: 50,
                list: ['Bernd'],
                placeholder: 'Bernd',
            },
        ],
        buildPayload: (f) => ({
            label_type: 'eigentum',
            data: { first: f.first.trim() },
        }),
    },

    marmalade: {
        title: 'Konfitüre',
        fields: [
            {
                id: 'geschmack', label: 'Geschmack', type: 'text',
                required: true, maxLength: 100, placeholder: 'Erdbeer',
                list: ['Erdbeer', 'Kirsche', 'Aprikose', 'Beeren', 'Holunder', 'Quitten', 'Pflaume', 'Orange'],
            },
            {
                id: 'received_from', label: 'Von (optional)', type: 'text',
                maxLength: 100, placeholder: 'Oma Gerda',
            },
            {
                id: 'received_on', label: 'Erhalten am', type: 'date',
                required: true, defaultValue: isoDate(),
            },
        ],
        buildPayload: (f) => ({
            label_type: 'marmalade',
            data: {
                geschmack: f.geschmack.trim(),
                ...(f.received_from.trim() && { received_from: f.received_from.trim() }),
                received_on: f.received_on,
            },
        }),
    },

    wine: {
        title: 'Wein',
        fields: [
            {
                id: 'weintyp', label: 'Weintyp', type: 'select',
                options: [
                    { value: 'Rot',   label: 'Rotwein' },
                    { value: 'Weiss', label: 'Weisswein' },
                    { value: 'Rosé',  label: 'Rosé' },
                ],
                defaultValue: 'Rot',
            },
            {
                id: 'weinart', label: 'Geschmack', type: 'select',
                options: [
                    { value: 'trocken',      label: 'Trocken' },
                    { value: 'halbtrocken',  label: 'Halbtrocken' },
                    { value: 'lieblich',     label: 'Lieblich' },
                ],
                defaultValue: 'trocken',
            },
            {
                id: 'received_from', label: 'Von (optional)', type: 'text',
                maxLength: 100, placeholder: 'Max',
            },
            {
                id: 'received_on', label: 'Erhalten am', type: 'date',
                required: true, defaultValue: isoDate(),
            },
        ],
        buildPayload: (f) => ({
            label_type: 'wine',
            data: {
                geschmack: `${f.weintyp}, ${f.weinart}`,
                ...(f.received_from.trim() && { received_from: f.received_from.trim() }),
                received_on: f.received_on,
            },
        }),
    },
};

const LABEL_GROUPS = [
    { title: 'Allgemein',    color: '#1565c0', types: ['freetext', 'qrcode'] },
    { title: 'Querformat',   color: '#00695c', types: ['line1', 'line2', 'line3', 'line4'] },
    { title: 'Post',         color: '#0288d1', types: ['address', 'senderlabel'] },
    { title: 'Beschriftung', color: '#283593', types: ['marmalade', 'wine', 'eigentum', 'filament'] },
];

// ── MQTT ──────────────────────────────────────────────────────────────────────

function initMQTT(username, key) {
    buildTopics(username);
    const clientId = 'pwa_' + Math.random().toString(36).slice(2, 10);
    mqttClient = mqtt.connect(AIO_BROKER, {
        clientId,
        username,
        password: key,
        clean: true,
        reconnectPeriod: 3000,
        connectTimeout: 10000,
    });
    mqttClient.on('connect', () => {
        isConnected = true;
        setStatusDot(true);
        setStatusBar('Verbunden', 'ok');
        mqttClient.subscribe(TOPIC_STATUS, { qos: 1 });
        mqttClient.subscribe(TOPIC_ACK,    { qos: 1 });
        mqttClient.subscribe(TOPIC_PLOTSTATUS, { qos: 1 });
    });
    mqttClient.on('offline', () => {
        isConnected = false;
        setStatusDot(false);
        setStatusBar('Verbindung getrennt — wird neu verbunden...', '');
    });
    mqttClient.on('error', (e) => {
        setStatusBar('Verbindungsfehler: ' + e.message, 'err');
    });
    mqttClient.on('message', (topic, message) => {
        try {
            const payload = JSON.parse(message.toString());
            if (topic === TOPIC_STATUS) {
                setPrinterStatus(payload.printer === 'online');
                if (payload.axidraw !== undefined) setAxidrawStatus(payload.axidraw === 'online');
            } else if (topic === TOPIC_PLOTSTATUS) {
                if (_plotListener) _plotListener(payload);
            } else if (topic === TOPIC_ACK && _ackHandler) {
                const handler = _ackHandler;
                _ackHandler = null;
                clearTimeout(handler.timer);
                handler.resolve(payload);
            }
        } catch (_) {}
    });
}

function waitForConnect(timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
        if (isConnected) { resolve(); return; }
        const timer = setTimeout(
            () => reject(new Error('Verbindungs-Timeout. Bitte Internetverbindung prüfen.')),
            timeoutMs,
        );
        mqttClient.once('connect', () => { clearTimeout(timer); resolve(); });
    });
}

function waitForAck(timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            _ackHandler = null;
            reject(new Error('timeout'));
        }, timeoutMs);
        _ackHandler = { resolve, reject, timer };
    });
}

function mqttPublish(topic, payload) {
    return new Promise((resolve, reject) => {
        mqttClient.publish(topic, JSON.stringify(payload), { qos: 1 }, (err) => {
            if (err) reject(err); else resolve();
        });
    });
}

// ── UI helpers ────────────────────────────────────────────────────────────────

function setStatusDot(ok) {
    const dot = document.getElementById('status-dot');
    if (dot) dot.className = 'status-dot' + (ok ? ' ok' : '');
}

let _printerOnline = null;

function setPrinterStatus(online) {
    _printerOnline = online;
    const el = document.getElementById('printer-status');
    if (el) {
        el.textContent = online ? 'Printer ON' : 'Printer OFF';
        el.className = 'printer-status ' + (online ? 'online' : 'offline');
    }
    const warn = document.getElementById('printer-warning');
    if (warn) warn.style.display = online ? 'none' : 'block';
}

function setAxidrawStatus(online) {
    _axidrawOnline = online;
    const el = document.getElementById('axidraw-warning');
    if (el) el.style.display = online ? 'none' : 'block';
}

function setStatusBar(msg, cls = '') {
    const bar = document.getElementById('status-bar');
    if (!bar) return;
    bar.textContent = msg;
    bar.className = 'status-bar' + (cls ? ' ' + cls : '');
}

function setPageTitle(t) {
    const el = document.getElementById('page-title');
    if (el) el.textContent = t;
    document.title = t ? t + ' — EasyLabel Home' : 'EasyLabel Home';
}

function showBack(show) {
    document.getElementById('back-btn').classList.toggle('hidden', !show);
}

function setApp(html) {
    document.getElementById('app').innerHTML = html;
}

function showFeedback(msg, success) {
    const el = document.getElementById('feedback');
    if (!el) return;
    el.textContent = msg;
    el.className = 'feedback ' + (success ? 'success' : 'error');
}

// ── Field renderer ────────────────────────────────────────────────────────────

function renderField(f) {
    const val = f.defaultValue || '';
    let input;

    if (f.type === 'textarea') {
        input = `<textarea id="${f.id}" name="${f.id}"
            ${f.required  ? 'required'               : ''}
            ${f.maxLength ? `maxlength="${f.maxLength}"` : ''}
            ${f.placeholder ? `placeholder="${escAttr(f.placeholder)}"` : ''}
        ></textarea>`;

    } else if (f.type === 'select') {
        const opts = f.options.map(o =>
            `<option value="${escAttr(o.value)}" ${o.value === val ? 'selected' : ''}>${escHTML(o.label)}</option>`
        ).join('');
        input = `<select id="${f.id}" name="${f.id}">${opts}</select>`;

    } else if (f.list) {
        const listId = f.id + '-list';
        const opts   = f.list.map(v => `<option value="${escAttr(v)}">`).join('');
        input = `
            <input type="text" id="${f.id}" name="${f.id}" list="${listId}"
                ${f.required ? 'required' : ''}
                value="${escAttr(val)}">
            <datalist id="${listId}">${opts}</datalist>`;

    } else {
        input = `<input type="${f.type}" id="${f.id}" name="${f.id}"
            ${f.required    ? 'required'                  : ''}
            ${f.min  !== undefined ? `min="${f.min}"`     : ''}
            ${f.max  !== undefined ? `max="${f.max}"`     : ''}
            ${f.maxLength   ? `maxlength="${f.maxLength}"` : ''}
            ${f.placeholder ? `placeholder="${escAttr(f.placeholder)}"` : ''}
            value="${escAttr(val)}">`;
    }

    return `
        <div class="form-group">
            <label for="${f.id}">${escHTML(f.label)}</label>
            ${input}
            ${f.printHint ? `<p class="hint only-print">${escHTML(f.printHint)}</p>` : ''}
        </div>`;
}

function escAttr(s) {
    return String(s).replace(/"/g, '&quot;');
}
function escHTML(s) {
    return String(s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;')
        .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ── Pages ─────────────────────────────────────────────────────────────────────

function showHome() {
    _plotListener = null;
    setPageTitle('EasyLabel Home');
    showBack(false);
    const html = LABEL_GROUPS.map(group => {
        const buttons = group.types.map(type => {
            const cfg = LABEL_TYPES[type];
            return `<button class="label-btn"
                style="--btn-bg:${escAttr(group.color)}"
                data-type="${escAttr(type)}">${escHTML(cfg.title)}</button>`;
        }).join('');
        return `<div class="label-group">
            <h3 class="group-title">${escHTML(group.title)}</h3>
            <div class="home-grid">${buttons}</div>
        </div>`;
    }).join('');
    setApp(`<div class="home-groups">${html}</div>`);
    document.querySelectorAll('.label-btn').forEach(btn => {
        btn.addEventListener('click', () => showLabelPage(btn.dataset.type));
    });
}

function showLabelPage(type) {
    const cfg = LABEL_TYPES[type];
    if (!cfg) { showHome(); return; }
    _plotListener = null;
    setPageTitle(cfg.title);
    showBack(true);

    const canPlot = !cfg.printerOnly;
    // the last font and font size are remembered on this device (not sensitive)
    const remembered = { plot_font: localStorage.getItem('plot_font'), plot_fontsize: localStorage.getItem('plot_fontsize') };
    const plotFields = PLOT_FIELDS.map(f =>
        f.options && f.options.some(o => o.value === remembered[f.id]) ? { ...f, defaultValue: remembered[f.id] } : f);
    const fields = cfg.fields.map(f => f.printOnly ? `<div class="only-print">${renderField(f)}</div>` : renderField(f)).join('');

    setApp(`
        <div class="only-print">
            <div id="printer-warning" class="printer-warning" style="${_printerOnline === false ? '' : 'display:none'}">
                &#9888; Drucker nicht erreichbar — Label wird trotzdem vorbereitet.
            </div>
        </div>
        <div class="only-plot hidden">
            <div id="axidraw-warning" class="printer-warning" style="${_axidrawOnline === false ? '' : 'display:none'}">
                &#9888; AxiDraw nicht erreichbar — USB-Kabel und Strom prüfen.
            </div>
        </div>
        <div class="card" id="form-card">
            ${canPlot ? `<div class="target-switch" role="group" aria-label="Ausgabe">
                <button type="button" data-target="print" class="active" aria-pressed="true">Etikettendrucker</button>
                <button type="button" data-target="plot" aria-pressed="false">Stiftplotter</button>
            </div>` : ''}
            <form id="label-form" novalidate>
                ${fields}
                ${canPlot ? `<div class="only-plot hidden">${plotFields.map(renderField).join('')}</div>` : ''}
                <button type="submit" class="btn-primary" id="send-btn">Drucken</button>
            </form>
        </div>
        <div class="card" id="plot-run-card" style="display:none">
            <div id="plot-msg" class="plot-msg"></div>
            <button type="button" class="btn-primary" id="plot-start-btn" style="display:none">Start</button>
            <button type="button" class="btn-secondary" id="plot-frame-btn" style="display:none">Rahmen</button>
            <button type="button" class="btn-secondary" id="plot-cancel-btn">Abbrechen</button>
        </div>
        <div id="feedback" class="feedback"></div>
    `);

    let target = 'print';
    const sendBtn = document.getElementById('send-btn');
    const sendLabel = () => target === 'plot' ? 'Zum Plotter senden' : 'Drucken';
    const resetSendBtn = () => { sendBtn.disabled = false; sendBtn.textContent = sendLabel(); };
    const clearFeedback = () => { const el = document.getElementById('feedback'); el.textContent = ''; el.className = 'feedback'; };
    const plot = canPlot ? initPlotControls(() => target === 'plot', resetSendBtn, clearFeedback) : null;

    const setTarget = (next) => {
        if (next === target) return;
        target = next;
        document.querySelectorAll('.target-switch button').forEach(b => {
            b.classList.toggle('active', b.dataset.target === target);
            b.setAttribute('aria-pressed', b.dataset.target === target);
        });
        document.querySelectorAll('.only-print').forEach(el => el.classList.toggle('hidden', target !== 'print'));
        document.querySelectorAll('.only-plot').forEach(el => el.classList.toggle('hidden', target !== 'plot'));
        clearFeedback();
        resetSendBtn();
        // pick up a plot job that is already waiting or running: ask the Pi for its state
        if (target === 'plot') plot.requestStatus(); else plot.stopWaiting();
    };
    document.querySelectorAll('.target-switch button').forEach(b =>
        b.addEventListener('click', () => setTarget(b.dataset.target)));

    document.getElementById('label-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const toPlotter = target === 'plot';
        const used = toPlotter ? [...cfg.fields.filter(f => !f.printOnly), ...PLOT_FIELDS] : cfg.fields;

        const formData = {};
        for (const f of [...cfg.fields, ...(canPlot ? PLOT_FIELDS : [])]) {
            formData[f.id] = document.getElementById(f.id).value;
        }

        for (const f of used) {
            if (f.required && !formData[f.id].trim()) {
                showFeedback(`Bitte "${f.label}" ausfüllen.`, false);
                document.getElementById(f.id).focus();
                return;
            }
        }
        const copies = parseInt(formData.plot_copies, 10);
        if (toPlotter && !(copies >= 1 && copies <= 20)) {
            showFeedback('Kopien: Zahl von 1 bis 20.', false);
            return;
        }

        sendBtn.disabled = true;
        sendBtn.textContent = 'Sende…';
        clearFeedback();

        try {
            if (!isConnected) {
                setStatusBar('Warte auf Verbindung…', '');
                await waitForConnect();
            }
            const payload = cfg.buildPayload(formData);
            if (toPlotter) {
                await plot.submit(payload, formData, copies);   // the button is reset by the Pi's answer
                return;
            }
            const ackPromise = waitForAck(30000);
            await mqttPublish(TOPIC_DATA, payload);
            sendBtn.textContent = 'Warte auf Bestätigung…';
            await ackPromise;
            showFeedback('✓ Druckauftrag gesendet!', true);
        } catch (err) {
            if (err.message === 'timeout') {
                showFeedback('Keine Antwort vom Raspberry — ist er eingeschaltet?', false);
            } else {
                showFeedback('Fehler: ' + err.message, false);
            }
        }
        resetSendBtn();
    });
}


// ── AxiDraw plot controls ─────────────────────────────────────────────────────
// The Pi renders the text, then waits for Start (paper in place, pen on the top-left corner of the
// field). With several copies it asks for Start again after each copy, so the paper can be changed.

function initPlotControls(isActive, resetSendBtn, clearFeedback) {
    const formCard  = document.getElementById('form-card');
    const runCard   = document.getElementById('plot-run-card');
    const msgEl     = document.getElementById('plot-msg');
    const startBtn  = document.getElementById('plot-start-btn');
    const frameBtn  = document.getElementById('plot-frame-btn');
    const cancelBtn = document.getElementById('plot-cancel-btn');
    let timer = null;

    const reqId = () => Math.random().toString(36).slice(2, 10);
    const showForm = () => {
        formCard.style.display = ''; runCard.style.display = 'none';
        resetSendBtn();
    };
    const showRun = (msg, canStart) => {
        formCard.style.display = 'none';
        runCard.style.display = '';
        msgEl.textContent = msg;
        startBtn.style.display = canStart ? '' : 'none';
        startBtn.disabled = false;
        frameBtn.style.display = canStart ? '' : 'none';
        frameBtn.disabled = false;
    };
    const arm = (ms, text) => {
        clearTimeout(timer);
        timer = setTimeout(() => showFeedback(text, false), ms);
    };
    const noAnswer = 'Keine Antwort vom Raspberry — ist er eingeschaltet?';

    _plotListener = (m) => {
        if (!isActive()) return;            // the page is set to the label printer
        clearTimeout(timer);
        const of = m.copies > 1 ? ` (Kopie ${m.copy} von ${m.copies})` : '';
        switch (m.state) {
            case 'rendering':
                showRun('Text wird vorbereitet…', false);
                arm(60000, noAnswer);
                break;
            case 'ready':
                clearFeedback();
                showRun(`Bereit${of}: Papier einlegen, Stift von Hand auf die linke obere Ecke des Feldes stellen. «Rahmen» zeigt die Lage ohne zu zeichnen, dann Start.`, true);
                break;
            case 'framing':
                showRun(`Rahmen wird gefahren${of} — der Stift bleibt oben…`, false);
                arm(120000, noAnswer);
                break;
            case 'plotting':
                showRun(`Zeichne${of}…`, false);
                break;
            case 'done':
                showForm();
                showFeedback('✓ Fertig gezeichnet.', true);
                break;
            case 'cancelled':
                showForm();
                showFeedback(m.reason ? `Abgebrochen (${m.reason}).` : 'Abgebrochen.', false);
                break;
            case 'failed':
                showForm();
                showFeedback('Fehler beim Zeichnen: ' + (m.reason || 'unbekannt'), false);
                break;
            case 'rejected':
                if (runCard.style.display === 'none') showForm();
                else { startBtn.disabled = false; frameBtn.disabled = false; }   // e.g. AxiDraw unplugged: plug in, tap again
                showFeedback(m.reason === 'busy'
                    ? 'Der Plotter ist noch mit einem anderen Auftrag beschäftigt.'
                    : m.reason, false);
                break;
            case 'idle':
                showForm();
                break;
        }
    };

    startBtn.addEventListener('click', async () => {
        startBtn.disabled = true;
        try {
            await mqttPublish(TOPIC_PLOTCMD, { action: 'start', req: reqId() });
            arm(30000, noAnswer);
        } catch (err) {
            showFeedback('Fehler: ' + err.message, false);
            startBtn.disabled = false;
        }
    });

    frameBtn.addEventListener('click', async () => {
        frameBtn.disabled = true; startBtn.disabled = true;
        clearFeedback();
        try {
            await mqttPublish(TOPIC_PLOTCMD, { action: 'frame', req: reqId() });
            arm(30000, noAnswer);
        } catch (err) {
            showFeedback('Fehler: ' + err.message, false);
            frameBtn.disabled = false; startBtn.disabled = false;
        }
    });

    cancelBtn.addEventListener('click', async () => {
        try { await mqttPublish(TOPIC_PLOTCMD, { action: 'cancel', req: reqId() }); }
        catch (err) { showFeedback('Fehler: ' + err.message, false); }
    });

    return {
        async submit(payload, f, copies) {
            localStorage.setItem('plot_font', f.plot_font);
            localStorage.setItem('plot_fontsize', f.plot_fontsize);
            await mqttPublish(TOPIC_PLOTCMD, {
                ...payload, format: f.plot_format, copies, req: reqId(),
                font: f.plot_font,
                fontsize: f.plot_fontsize === 'var' ? 'var' : parseInt(f.plot_fontsize, 10),
            });
            arm(30000, noAnswer);
        },
        requestStatus() {
            if (isConnected) mqttPublish(TOPIC_PLOTCMD, { action: 'status', req: reqId() }).catch(() => {});
        },
        stopWaiting() { clearTimeout(timer); },
    };
}

// ── Setup page ────────────────────────────────────────────────────────────────

function showSetupPage() {
    _plotListener = null;
    const creds = getCredentials();
    setPageTitle('Einstellungen');
    showBack(false);
    setApp(`
        <div class="card">
            <form id="setup-form" novalidate>
                <div class="form-group">
                    <label for="setup-username">Adafruit IO Benutzername</label>
                    <input type="text" id="setup-username" required
                        value="${escAttr(creds ? creds.username : '')}"
                        placeholder="dein_benutzername">
                </div>
                <div class="form-group">
                    <label for="setup-key">Adafruit IO Key</label>
                    <input type="password" id="setup-key" required
                        value="${escAttr(creds ? creds.key : '')}"
                        placeholder="aio_xxxxxxxxxxxx">
                </div>
                <button type="submit" class="btn-primary">Speichern</button>
            </form>
            <div id="feedback" class="feedback"></div>
        </div>
    `);

    document.getElementById('setup-form').addEventListener('submit', (e) => {
        e.preventDefault();
        const username = document.getElementById('setup-username').value.trim();
        const key      = document.getElementById('setup-key').value.trim();
        if (!username || !key) {
            showFeedback('Bitte beide Felder ausfüllen.', false);
            return;
        }
        saveCredentials(username, key);
        if (mqttClient) mqttClient.end(true);
        mqttClient  = null;
        isConnected = false;
        showHome();
        initMQTT(username, key);
    });
}

// ── Router ────────────────────────────────────────────────────────────────────

function route() {
    const creds = getCredentials();
    if (!creds) { showSetupPage(); return; }

    const p    = new URLSearchParams(location.search);
    const type = p.get('type');

    if (type && LABEL_TYPES[type]) showLabelPage(type);
    else                           showHome();
}

// ── Init ──────────────────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('back-btn').addEventListener('click', () => showHome());
    document.getElementById('settings-btn').addEventListener('click', () => showSetupPage());

    const creds = getCredentials();
    if (creds) initMQTT(creds.username, creds.key);

    route();
});
