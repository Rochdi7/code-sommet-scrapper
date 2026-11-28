#!/usr/bin/env node
// Launch a WhatsApp + email outreach campaign for one scrape job from the terminal.
//
// Uses the same templates and rules as the WhatsApp page: leads without a website
// never get a "redesign" pitch and leads with one never get a "no website" pitch;
// templates rotate through a pool and wording is varied per message. Templates are
// loaded from web/static (whatsapp.html + js/outreach.js), so the UI and this
// script always send the same text.
//
// Without --send it only prints a preview. Run on the VPS (no install needed):
//
//   docker run --rm --network host -v /var/www/scrape:/app:ro node:20-alpine \
//     node /app/scripts/launch-campaign.js --job a9a00afe [--send]
//
// Options:
//   --job ID            job id or its first characters (required)
//   --send              actually start the campaigns (default: preview only)
//   --channels LIST     whatsapp,email (default both)
//   --delay-min SEC     min delay between messages, both channels (default 1080 = 18 min)
//   --delay-max SEC     max delay between messages, both channels (default 1320 = 22 min)
//   --limit N           WhatsApp daily limit, minus what was already sent today (default 40)
//   --email-limit N     max emails in this campaign (default: no limit)
//   --templates LIST    rotation pool (default nosite-fr,redesign-fr,social-fr,ecommerce-fr);
//                       "none" = only nosite-fr / redesign-fr by website
//   --name TEXT         campaign name (default: job name from CSV file id + date)
//   --batch-size N      WhatsApp: extra pause after every N messages (default 10)
//   --batch-pause MIN   WhatsApp: length of that pause in minutes (default 5)
//   --no-vary           send templates word for word (no greeting/closing variation)
//   --no-portfolio      do not attach the portfolio PDF on WhatsApp
//   --wa-url URL        WhatsApp bridge (default http://127.0.0.1:3001)
//   --email-url URL     email bridge (default http://127.0.0.1:3002)
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'gmapsdata');
const DEFAULT_POOL = ['nosite-fr', 'redesign-fr', 'social-fr', 'ecommerce-fr'];
const SECONDS_PER_HOUR = 3600;

// ---------------------------------------------------------------- arguments
function parseArgs(argv) {
    const opts = {
        job: '', send: false, channels: ['whatsapp', 'email'],
        delayMin: 1080, delayMax: 1320, limit: 40, emailLimit: 0,
        templates: DEFAULT_POOL, name: '', batchSize: 10, batchPause: 5,
        vary: true, portfolio: true,
        waUrl: 'http://127.0.0.1:3001', emailUrl: 'http://127.0.0.1:3002',
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const val = () => {
            if (i + 1 >= argv.length) fail('missing value for ' + a);
            return argv[++i];
        };
        const num = () => {
            const n = Number(val());
            if (!Number.isFinite(n) || n < 0) fail('invalid number for ' + a);
            return n;
        };
        switch (a) {
            case '--job': opts.job = val(); break;
            case '--send': opts.send = true; break;
            case '--channels': opts.channels = val().split(',').map(s => s.trim()).filter(Boolean); break;
            case '--delay-min': opts.delayMin = num(); break;
            case '--delay-max': opts.delayMax = num(); break;
            case '--limit': opts.limit = num(); break;
            case '--email-limit': opts.emailLimit = num(); break;
            case '--templates': {
                const v = val();
                opts.templates = v === 'none' ? [] : v.split(',').map(s => s.trim()).filter(Boolean);
                break;
            }
            case '--name': opts.name = val(); break;
            case '--batch-size': opts.batchSize = num(); break;
            case '--batch-pause': opts.batchPause = num(); break;
            case '--no-vary': opts.vary = false; break;
            case '--no-portfolio': opts.portfolio = false; break;
            case '--wa-url': opts.waUrl = val().replace(/\/+$/, ''); break;
            case '--email-url': opts.emailUrl = val().replace(/\/+$/, ''); break;
            case '-h': case '--help':
                console.log(fs.readFileSync(__filename, 'utf8').split('\n').filter(l => l.startsWith('//')).map(l => l.slice(3)).join('\n'));
                process.exit(0);
                break;
            default: fail('unknown option ' + a + ' (see --help)');
        }
    }
    if (!opts.job) fail('--job is required');
    if (opts.delayMax < opts.delayMin) opts.delayMax = opts.delayMin;
    for (const c of opts.channels) {
        if (c !== 'whatsapp' && c !== 'email') fail('unknown channel ' + c);
    }
    return opts;
}

function fail(msg) {
    console.error('ERROR: ' + msg);
    process.exit(1);
}

// ---------------------------------------------------------------- templates
// Load the exact templates/helpers the web UI uses.
function loadTemplates() {
    const html = fs.readFileSync(path.join(ROOT, 'web/static/templates/whatsapp.html'), 'utf8');
    const m = html.match(/const TEMPLATES = (\{[\s\S]*?\n {4}\});/);
    if (!m) fail('could not find WhatsApp TEMPLATES in whatsapp.html');
    const waTemplates = vm.runInNewContext('(' + m[1] + ')');

    const sandbox = { window: {} };
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'web/static/js/outreach.js'), 'utf8'), sandbox);
    const outreach = sandbox.window.Outreach;
    if (!outreach) fail('could not load web/static/js/outreach.js');

    return { waTemplates, outreach };
}

// ---------------------------------------------------------------- CSV
// RFC 4180 parser: handles quoted fields containing commas, quotes and newlines.
function parseCSV(text) {
    const rows = [];
    let row = [], field = '', inQuotes = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inQuotes) {
            if (ch === '"') {
                if (text[i + 1] === '"') { field += '"'; i++; } else { inQuotes = false; }
            } else {
                field += ch;
            }
            continue;
        }
        if (ch === '"') inQuotes = true;
        else if (ch === ',') { row.push(field); field = ''; }
        else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
        else if (ch !== '\r') field += ch;
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return rows;
}

function findJobCSV(jobArg) {
    if (/[\\/]|\.\./.test(jobArg)) fail('invalid job id');
    const matches = fs.readdirSync(DATA_DIR).filter(f => f.endsWith('.csv') && f.startsWith(jobArg));
    if (matches.length === 0) fail('no CSV found in ' + DATA_DIR + ' for job ' + jobArg);
    if (matches.length > 1) fail('job id ' + jobArg + ' is ambiguous: ' + matches.join(', '));
    return path.join(DATA_DIR, matches[0]);
}

function loadLeads(csvPath) {
    const rows = parseCSV(fs.readFileSync(csvPath, 'utf8'));
    if (rows.length < 2) return [];
    const header = rows[0].map(h => h.trim().toLowerCase());
    const col = (name) => header.indexOf(name);
    const idx = {
        title: col('title'), phone: col('phone'), website: col('website'),
        emails: col('emails'), category: col('category'), address: col('address'),
    };
    const get = (row, k) => (idx[k] >= 0 && idx[k] < row.length ? row[idx[k]].trim() : '');
    return rows.slice(1).filter(r => r.length > 1).map(r => ({
        business: get(r, 'title'), phone: get(r, 'phone'), website: get(r, 'website'),
        email: get(r, 'emails'), category: get(r, 'category'), address: get(r, 'address'),
    }));
}

// ---------------------------------------------------------------- rules (mirror whatsapp.html)
function hasWebsite(r) {
    return !!(r.website && r.website.trim() && r.website.trim() !== '--');
}

function detectTemplate(r) {
    return hasWebsite(r) ? 'redesign-fr' : 'nosite-fr';
}

// Same normalisation as cleanPhone() in wa-bridge.
function cleanPhone(raw) {
    let num = String(raw || '').replace(/[\s\-+()]/g, '');
    if (/^0[567]\d{8}$/.test(num)) num = '212' + num.slice(1);
    return num;
}

// Moroccan landline / fax (not on WhatsApp).
function isLandline(cleaned) {
    return cleaned.startsWith('2125');
}

function makePicker(pool, outreach) {
    const rotators = {};
    return function pick(r) {
        if (!pool.length) return detectTemplate(r);
        const site = hasWebsite(r);
        let sub = pool.filter(k => (site ? !k.startsWith('nosite-') : !k.startsWith('redesign-')));
        if (!sub.length) sub = pool;
        const key = sub.join(',');
        rotators[key] = rotators[key] || outreach.makeRotator(sub);
        return rotators[key]();
    };
}

function fillMessage(template, r) {
    return template
        .replace(/\{business\}/g, r.business || r.phone)
        .replace(/\{phone\}/g, r.phone || '')
        .replace(/\{email\}/g, r.email || '')
        .replace(/\{category\}/g, r.category || '')
        .replace(/\{address\}/g, r.address || '');
}

// ---------------------------------------------------------------- bridges
async function getJSON(url) {
    const resp = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!resp.ok) throw new Error(url + ' -> HTTP ' + resp.status);
    return resp.json();
}

async function postJSON(url, body) {
    const resp = await fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
    });
    const text = await resp.text();
    if (!resp.ok) throw new Error(url + ' -> HTTP ' + resp.status + ': ' + text);
    return text ? JSON.parse(text) : {};
}

async function tryGet(url, fallback, warnings) {
    try {
        return await getJSON(url);
    } catch (e) {
        warnings.push('could not reach ' + url + ' (' + e.message + ')');
        return fallback;
    }
}

// ---------------------------------------------------------------- build campaigns
function buildWhatsApp(leads, opts, tpl, sentPhones, sentToday) {
    const pick = makePicker(opts.templates.filter(k => tpl.waTemplates[k]), tpl.outreach);
    const skipped = { noPhone: 0, landline: 0, alreadySent: 0, duplicate: 0, overLimit: 0 };
    const seen = new Set();
    const messages = [];
    const remaining = Math.max(0, opts.limit - sentToday);
    for (const r of leads) {
        const phone = cleanPhone(r.phone);
        if (!phone) { skipped.noPhone++; continue; }
        if (isLandline(phone)) { skipped.landline++; continue; }
        if (sentPhones.has(phone)) { skipped.alreadySent++; continue; }
        if (seen.has(phone)) { skipped.duplicate++; continue; }
        seen.add(phone);
        if (messages.length >= remaining) { skipped.overLimit++; continue; }
        const key = pick(r);
        let text = fillMessage(tpl.waTemplates[key] || tpl.waTemplates['nosite-fr'], r);
        text = opts.vary ? tpl.outreach.varyMessage(text) : tpl.outreach.spin(text);
        messages.push({ phone, business: r.business, message: text, template: key, hasSite: hasWebsite(r) });
    }
    return { messages, skipped, remaining };
}

function buildEmail(leads, opts, tpl, sentEmails) {
    const ET = tpl.outreach.EMAIL_TEMPLATES;
    const pick = makePicker(opts.templates.filter(k => ET[k]), tpl.outreach);
    const skipped = { noEmail: 0, alreadySent: 0, duplicate: 0, overLimit: 0 };
    const seen = new Set();
    const messages = [];
    for (const r of leads) {
        const email = tpl.outreach.firstValidEmail(r.email);
        if (!email) { skipped.noEmail++; continue; }
        const k = email.toLowerCase();
        if (sentEmails.has(k)) { skipped.alreadySent++; continue; }
        if (seen.has(k)) { skipped.duplicate++; continue; }
        seen.add(k);
        if (opts.emailLimit > 0 && messages.length >= opts.emailLimit) { skipped.overLimit++; continue; }
        const key = pick(r);
        const t = ET[key] || ET['nosite-fr'];
        const fill = (x) => x.replace(/\{\{business_name\}\}/g, r.business || 'Madame, Monsieur');
        messages.push({
            to: email, business: r.business, template: key, hasSite: hasWebsite(r),
            subject: tpl.outreach.spin(fill(t.subject)),
            body: opts.vary ? tpl.outreach.varyMessage(fill(t.body)) : tpl.outreach.spin(fill(t.body)),
        });
    }
    return { messages, skipped };
}

function templateCounts(messages) {
    const counts = {};
    for (const m of messages) {
        const k = (m.hasSite ? 'has site   ' : 'no site    ') + m.template;
        counts[k] = (counts[k] || 0) + 1;
    }
    return Object.keys(counts).sort().map(k => '    ' + k + ': ' + counts[k]).join('\n');
}

function hours(count, opts) {
    const avg = (opts.delayMin + opts.delayMax) / 2;
    return (Math.max(0, count - 1) * avg / SECONDS_PER_HOUR).toFixed(1);
}

function indent(text) {
    return text.split('\n').map(l => '    | ' + l).join('\n');
}

// ---------------------------------------------------------------- main
async function main() {
    const opts = parseArgs(process.argv.slice(2));
    const tpl = loadTemplates();
    const csvPath = findJobCSV(opts.job);
    const jobId = path.basename(csvPath, '.csv');
    const leads = loadLeads(csvPath);
    const name = opts.name || ('Job ' + jobId.slice(0, 8) + ' - ' + new Date().toISOString().slice(0, 10));
    const warnings = [];
    const wantWA = opts.channels.includes('whatsapp');
    const wantEmail = opts.channels.includes('email');

    console.log('Job      ' + jobId + ' (' + leads.length + ' leads)');
    console.log('Campaign ' + name);
    console.log('Delay    ' + opts.delayMin + '-' + opts.delayMax + ' s between messages (both channels)');
    console.log('Pool     ' + (opts.templates.length ? opts.templates.join(', ') : 'none (nosite-fr / redesign-fr by website)'));

    let wa = null;
    if (wantWA) {
        const st = await tryGet(opts.waUrl + '/status', null, warnings);
        const sent = await tryGet(opts.waUrl + '/sent-phones', { phones: [] }, warnings);
        const today = await tryGet(opts.waUrl + '/daily-count', { sent_today: 0 }, warnings);
        wa = buildWhatsApp(leads, opts, tpl, new Set((sent.phones || []).map(cleanPhone)), today.sent_today || 0);
        wa.status = st;
        const s = wa.skipped;
        console.log('\nWHATSAPP  ' + (st ? (st.connected ? 'connected as ' + st.phone : 'NOT CONNECTED') : 'bridge unreachable'));
        console.log('  to send: ' + wa.messages.length + ' (daily limit ' + opts.limit + ', ' + (today.sent_today || 0) + ' already sent today)');
        console.log('  skipped: ' + s.noPhone + ' no phone, ' + s.landline + ' landline, ' + s.alreadySent + ' already messaged, ' +
            s.duplicate + ' duplicate, ' + s.overLimit + ' over today\'s limit (launch again tomorrow)');
        console.log('  templates:\n' + templateCounts(wa.messages));
        console.log('  takes about ' + hours(wa.messages.length, opts) + ' h (+ batch pauses)');
    }

    let em = null;
    if (wantEmail) {
        const st = await tryGet(opts.emailUrl + '/status', null, warnings);
        const sent = await tryGet(opts.emailUrl + '/sent-emails', { emails: [] }, warnings);
        em = buildEmail(leads, opts, tpl, new Set((sent.emails || []).map(e => e.toLowerCase())));
        em.status = st;
        const s = em.skipped;
        console.log('\nEMAIL     ' + (st ? (st.configured ? 'SMTP ' + st.email : 'SMTP NOT CONFIGURED') : 'bridge unreachable'));
        console.log('  to send: ' + em.messages.length);
        console.log('  skipped: ' + s.noEmail + ' no valid email, ' + s.alreadySent + ' already emailed, ' + s.duplicate + ' duplicate' +
            (s.overLimit ? ', ' + s.overLimit + ' over --email-limit' : ''));
        console.log('  templates:\n' + templateCounts(em.messages));
        console.log('  takes about ' + hours(em.messages.length, opts) + ' h');
    }

    if (!opts.send) {
        const sampleWA = wa && [wa.messages.find(m => !m.hasSite), wa.messages.find(m => m.hasSite)].filter(Boolean);
        (sampleWA || []).forEach(m => console.log('\nSample WhatsApp (' + (m.hasSite ? 'has site' : 'no site') + ', ' + m.template + ') to ' + m.phone + ':\n' + indent(m.message)));
        const sampleEm = em && [em.messages.find(m => !m.hasSite), em.messages.find(m => m.hasSite)].filter(Boolean);
        (sampleEm || []).forEach(m => console.log('\nSample email (' + (m.hasSite ? 'has site' : 'no site') + ', ' + m.template + ') to ' + m.to + ':\n    Subject: ' + m.subject + '\n' + indent(m.body)));
        warnings.forEach(w => console.log('\nWARNING: ' + w));
        console.log('\nPreview only - nothing was sent. Add --send to start the campaign(s).');
        return;
    }

    let failed = false;
    if (wa) {
        if (!wa.status || !wa.status.connected) {
            console.log('\nWhatsApp NOT started: bridge not connected (scan the QR code on the WhatsApp page).');
            failed = true;
        } else if (wa.messages.length === 0) {
            console.log('\nWhatsApp: nothing to send.');
        } else {
            try {
                const res = await postJSON(opts.waUrl + '/bulk-send', {
                    messages: wa.messages.map(({ phone, business, message }) => ({ phone, business, message })),
                    delayMin: opts.delayMin, delayMax: opts.delayMax,
                    batchSize: opts.batchSize, batchPauseMin: opts.batchPause,
                    attachPortfolio: opts.portfolio, campaignName: name,
                });
                console.log('\nWhatsApp campaign started: ' + res.campaignId + ' (' + res.total + ' messages)');
            } catch (e) {
                console.log('\nWhatsApp NOT started: ' + e.message);
                failed = true;
            }
        }
    }
    if (em) {
        if (!em.status || !em.status.configured) {
            console.log('Email NOT started: SMTP is not configured (Email page > SMTP Settings).');
            failed = true;
        } else if (em.messages.length === 0) {
            console.log('Email: nothing to send.');
        } else {
            try {
                await postJSON(opts.emailUrl + '/campaigns', {
                    name: name + ' (email)',
                    messages: em.messages.map(({ to, business, template, subject, body }) => ({ to, business, template, subject, body })),
                    delayMin: opts.delayMin, delayMax: opts.delayMax,
                });
                console.log('Email campaign started (' + em.messages.length + ' emails)');
            } catch (e) {
                console.log('Email NOT started: ' + e.message);
                failed = true;
            }
        }
    }
    console.log('\nFollow progress on the WhatsApp and Email pages.');
    if (failed) process.exit(1);
}

main().catch(e => fail(e.stack || e.message));
