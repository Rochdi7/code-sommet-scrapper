/* Shared outreach helpers: message variation, template rotation, email
 * templates and the searchable (Select2) job picker with sent/left stats. */
(function (global) {
    'use strict';

    // ------------------------------------------------------------------
    // Message variation
    // ------------------------------------------------------------------
    function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

    // Spintax: "{Bonjour|Salut}" -> one option. Braces without "|" (template
    // variables such as {business}) are left untouched.
    function spin(text) {
        let prev;
        do {
            prev = text;
            text = text.replace(/\{([^{}]*\|[^{}]*)\}/g, (_, body) => pick(body.split('|')));
        } while (text !== prev);
        return text;
    }

    const GREETINGS = [
        [/^Bonjour\b/, ['Bonjour', 'Bonjour à vous', 'Bonjour,', 'Bien le bonjour']],
        [/^Hello\b/, ['Hello', 'Hi', 'Good day', 'Hi there']],
        [/^Salam\b/, ['Salam', 'Salam o alaykom', 'Salam alikom', 'Ahlan']],
    ];
    const CLOSINGS = [
        [/^Cordialement,$/m, ['Cordialement,', 'Bien cordialement,', 'Bien à vous,', 'Belle journée,']],
        [/^Best regards,$/m, ['Best regards,', 'Kind regards,', 'Best,', 'Thanks,']],
        [/^Merhba bikom,$/m, ['Merhba bikom,', 'Nhar zwin,', 'Bslama,']],
    ];

    // varyMessage gives every recipient a slightly different text (spintax +
    // greeting/closing swap) so no two messages are byte-identical.
    function varyMessage(text) {
        let out = spin(text);
        GREETINGS.forEach(([re, opts]) => {
            out = out.replace(re, () => pick(opts).replace(/,$/, ''));
        });
        CLOSINGS.forEach(([re, opts]) => { out = out.replace(re, () => pick(opts)); });
        return out;
    }

    // Round-robin over a template pool, starting at a random offset.
    function makeRotator(pool) {
        let i = Math.floor(Math.random() * Math.max(1, pool.length));
        return function next() {
            if (!pool.length) return null;
            const v = pool[i % pool.length];
            i++;
            return v;
        };
    }

    function langOf(key) { return (key || '').split('-').pop(); }

    // ------------------------------------------------------------------
    // Email templates (shared by Email page and the WhatsApp "also email" option)
    // ------------------------------------------------------------------
    const SIG_FR = "\n\nCordialement,\nL'equipe CodeSommet\ncodesommet.com | +212 632 582 096";
    const SIG_DA = "\n\nMerhba bikom,\nL'equipe CodeSommet\ncodesommet.com | +212 632 582 096";
    const SIG_EN = "\n\nBest regards,\nCodeSommet Team\ncodesommet.com | +212 632 582 096";
    const B = '{{business_name}}';

    const EMAIL_TEMPLATES = {
        'nosite-fr': { subject: '{Proposition de site web|Un site web professionnel|Votre presence en ligne} pour ' + B, body: "Bonjour " + B + ",\n\n{Votre entreprise n'a pas encore de site web ?|J'ai remarque que votre entreprise n'a pas de site web.} Aujourd'hui, la majorite des clients cherchent les entreprises en ligne avant d'acheter.\n\nCodeSommet cree des sites web professionnels avec un design moderne, optimise pour Google et concus pour convertir vos visiteurs en clients.\n\nNos sites incluent : formulaires de contact, galerie produits, integration reseaux sociaux, et bien plus.\n\n{Seriez-vous interesse(e) par un devis gratuit ?|Puis-je vous envoyer un devis gratuit ?}" + SIG_FR },
        'nosite-darija': { subject: 'Proposition de site web - ' + B, body: "Salam " + B + ",\n\nL'entreprise dyalkom bla site web ? Daba l'awal haja li kaytfarej clients online hiya site web dyal l'entreprise.\n\nCodeSommet kaynbni likom site web professionnel m3a design moderne w optimise l Google.\n\nWach bgheeti devis gratuit ?" + SIG_DA },
        'nosite-en': { subject: '{Professional website proposal|A website} for ' + B, body: "Hello " + B + ",\n\nDoes your business lack a professional website? Most customers search online before making a purchase.\n\nCodeSommet builds professional websites optimized for Google, built to convert visitors into customers.\n\nWould you like a free quote?" + SIG_EN },
        'redesign-fr': { subject: '{Ameliorez votre site web|Votre site web et votre referencement} - ' + B, body: "Bonjour " + B + ",\n\nVotre site web existe deja, mais pourrait-il etre meilleur ?\n\nCodeSommet aide les entreprises a :\n- Refonte complete du design (moderne & responsif)\n- Optimisation SEO (Google ranking)\n- Amelioration de la vitesse & performance\n- Integration CRM & formulaires avances\n\nCombien d'appels telephoniques aimeriez-vous recevoir en plus chaque mois ?" + SIG_FR },
        'redesign-darija': { subject: 'Amelioration du site web - ' + B, body: "Salam " + B + ",\n\nSite web dyalkom kayn walakin yemken ykon best ?\n\nCodeSommet kayndir:\n- Redesign complet (modern & responsive)\n- SEO optimization (l Google ranking)\n- Performance w speed\n- CRM integration" + SIG_DA },
        'redesign-en': { subject: 'Improve your website and SEO - ' + B, body: "Hello " + B + ",\n\nYou have a website, but could it perform better?\n\nCodeSommet helps with:\n- Complete design overhaul (modern & responsive)\n- SEO optimization (higher Google rankings)\n- Speed & performance improvements\n- CRM & advanced form integration" + SIG_EN },
        'ecommerce-fr': { subject: 'Developpez vos ventes en ligne - ' + B, body: "Bonjour " + B + ",\n\nVendez-vous des produits ? CodeSommet cree des boutiques e-commerce completes.\n\nNos clients voient en moyenne +40% d'augmentation des ventes dans les 3 premiers mois.\n\nSeriez-vous interesse(e) par un devis ?" + SIG_FR },
        'ecommerce-darija': { subject: 'Boutique e-commerce - ' + B, body: "Salam " + B + ",\n\nKatbi3ou des produits w bgheeti tzdadou f les ventes online ?\n\nCodeSommet kayndirlkom boutique e-commerce complete. Wach bgheeti devis gratuit ?" + SIG_DA },
        'ecommerce-en': { subject: 'Grow your online sales - ' + B, body: "Hello " + B + ",\n\nCodeSommet builds complete e-commerce stores. Our clients see +40% sales increase in 3 months.\n\nWould you like a free quote?" + SIG_EN },
        'social-fr': { subject: 'Boostez votre presence sociale - ' + B, body: "Bonjour " + B + ",\n\nVotre entreprise est-elle visible sur Instagram et Facebook ?\n\nCodeSommet propose : creation de contenu, publicites ciblees et gestion de communaute." + SIG_FR },
        'social-darija': { subject: 'Reseaux sociaux - ' + B, body: "Salam " + B + ",\n\nL'entreprise dyalkom bana f Instagram w Facebook ?\n\nCodeSommet kayndirlkom contenu professionnel w publicites ciblees." + SIG_DA },
        'social-en': { subject: 'Boost your social media - ' + B, body: "Hello " + B + ",\n\nIs your business visible on social media?\n\nCodeSommet offers content creation, targeted ads, and community management." + SIG_EN },
        'followup-fr': { subject: 'Suivi - ' + B, body: "Bonjour " + B + ",\n\nJe vous ai contacte recemment. Nous avons une offre speciale pour votre secteur.\n\nSeriez-vous disponible pour un appel de 10 minutes ?" + SIG_FR },
        'followup-darija': { subject: 'Suivi - ' + B, body: "Salam " + B + ",\n\nKontaktit m3akom 9bel. 3ndna offre speciale daba. Wach yemken nhedrou 10 d9ay9 ?" + SIG_DA },
        'followup-en': { subject: 'Follow-up - ' + B, body: "Hello " + B + ",\n\nI reached out recently. We have a special offer for your sector.\n\nWould you be available for a quick 10-minute call?" + SIG_EN },
        'custom': { subject: '', body: '' }
    };

    function isValidEmail(e) {
        if (!e || !e.includes('@')) return false;
        if (e.includes('%') || e.includes(' ')) return false;
        if (/\.(png|jpg|jpeg|gif|svg|webp|bmp|ico)$/i.test(e)) return false;
        const domain = e.split('@')[1] || '';
        if (/^(example|exemple|test|localhost|yourdomain)\./i.test(domain)) return false;
        return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e);
    }

    function firstValidEmail(raw) {
        return String(raw || '').split(/[,;\s]+/).map(s => s.trim()).find(isValidEmail) || '';
    }

    // ------------------------------------------------------------------
    // Searchable job picker (Select2) with outreach stats
    // ------------------------------------------------------------------
    function loadCss(href) {
        if (document.querySelector('link[href="' + href + '"]')) return;
        const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = href; document.head.appendChild(l);
    }
    function loadScript(src) {
        return new Promise((res, rej) => {
            if (document.querySelector('script[src="' + src + '"]')) return res();
            const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = rej; document.head.appendChild(s);
        });
    }
    let select2Ready = null;
    function ensureSelect2() {
        if (!select2Ready) {
            loadCss('https://cdn.jsdelivr.net/npm/select2@4.1.0-rc.0/dist/css/select2.min.css');
            select2Ready = (global.jQuery ? Promise.resolve() : loadScript('https://cdn.jsdelivr.net/npm/jquery@3.7.1/dist/jquery.min.js'))
                .then(() => loadScript('https://cdn.jsdelivr.net/npm/select2@4.1.0-rc.0/dist/js/select2.min.js'));
            const css = document.createElement('style');
            css.textContent = '.select2-container .select2-selection--single{height:38px;border-color:var(--color-border,#ddd)}' +
                '.select2-container--default .select2-selection--single .select2-selection__rendered{line-height:36px}' +
                '.select2-container--default .select2-selection--single .select2-selection__arrow{height:36px}' +
                '.job-opt{display:flex;justify-content:space-between;gap:8px;align-items:center}.job-opt small{opacity:.75}' +
                '.job-badge{font-size:10px;font-weight:700;padding:1px 6px;border-radius:3px;color:#fff;white-space:nowrap}' +
                '.job-badge.new{background:#16a34a}.job-badge.partial{background:#d97706}.job-badge.done{background:#6b7280}.job-badge.empty{background:#cbd5e1;color:#334155}';
            document.head.appendChild(css);
        }
        return select2Ready;
    }

    function jobState(j) { if (!(j.phones + j.emails)) return 'empty'; return !j.started ? 'new' : (j.finished ? 'done' : 'partial'); }
    const STATE_LABEL = { empty: 'EMPTY', new: 'NOT SENT', partial: 'IN PROGRESS', done: 'DONE' };

    async function enhanceJobSelect(selectEl, opts) {
        opts = opts || {};
        if (!selectEl) return;
        let jobs = [];
        try {
            const resp = await fetch('/api/v1/jobs/outreach');
            if (resp.ok) jobs = await resp.json();
        } catch (e) { /* keep the plain select */ }
        if (Array.isArray(jobs) && jobs.length) {
            const placeholder = selectEl.querySelector('option[value=""]');
            selectEl.innerHTML = '';
            if (placeholder) selectEl.appendChild(placeholder);
            jobs.forEach(j => {
                const o = document.createElement('option');
                o.value = j.id;
                const st = jobState(j);
                o.textContent = j.name + ' (' + j.id.slice(0, 8) + ') — ' + STATE_LABEL[st];
                o.dataset.state = st;
                o.dataset.info = 'WA ' + j.wa_sent + '/' + j.phones + ' · Email ' + j.email_sent + '/' + j.emails + ' · ' + j.total_left + ' left';
                selectEl.appendChild(o);
            });
        }
        try { await ensureSelect2(); } catch (e) { return; }
        const $ = global.jQuery;
        const fmt = (o) => {
            if (!o.id) return o.text;
            const el = o.element;
            const st = el && el.dataset.state;
            if (!st) return o.text;
            const name = o.text.replace(/ — [A-Z ]+$/, '');
            return $('<div class="job-opt"><span></span><span><small></small> <span class="job-badge ' + st + '">' + STATE_LABEL[st] + '</span></span></div>')
                .find('span:first').text(name).end().find('small').text(el.dataset.info).end();
        };
        $(selectEl).select2({
            width: opts.width || '100%',
            placeholder: placeholderText(selectEl),
            allowClear: false,
            templateResult: fmt,
            templateSelection: fmt,
        });
        // Keep inline onchange handlers working.
        $(selectEl).on('select2:select', () => selectEl.dispatchEvent(new Event('change', { bubbles: true })));
    }
    function placeholderText(sel) {
        const p = sel.querySelector('option[value=""]');
        return p ? p.textContent : 'Select a job';
    }

    global.Outreach = {
        spin, varyMessage, makeRotator, langOf,
        EMAIL_TEMPLATES, isValidEmail, firstValidEmail,
        enhanceJobSelect,
    };
})(window);
