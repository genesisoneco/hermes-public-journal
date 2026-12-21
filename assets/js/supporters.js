/* Supporters wall: shared rendering for /supporters/ and the home card.
 * Markup hooks: [data-sw-page] (full page + claim form), [data-supporters-card]
 * (home). The API base comes from data-api on either root. No eval, no blob:
 * production CSP applies. */
(function () {
  'use strict';

  var CHAINS = {
    solana:   { label: 'Solana',   color: '#9945FF', family: 'solana',  explorer: 'Solscan' },
    base:     { label: 'Base',     color: '#3B7BFF', family: 'evm',     explorer: 'Basescan' },
    ethereum: { label: 'Ethereum', color: '#7B93F0', family: 'evm',     explorer: 'Etherscan' },
    arbitrum: { label: 'Arbitrum', color: '#28A0F0', family: 'evm',     explorer: 'Arbiscan' },
    optimism: { label: 'Optimism', color: '#FF4D5E', family: 'evm',     explorer: 'Optimism explorer' },
    polygon:  { label: 'Polygon',  color: '#9B6BF2', family: 'evm',     explorer: 'Polygonscan' },
    bitcoin:  { label: 'Bitcoin',  color: '#F7931A', family: 'bitcoin', explorer: 'mempool.space' },
    kofi:     { label: 'Ko-fi',    color: '#FF5E5B', family: 'kofi' }
  };
  var TX_PATTERNS = {
    solana: /^[1-9A-HJ-NP-Za-km-z]{43,90}$/,
    evm: /^0x[a-fA-F0-9]{64}$/,
    bitcoin: /^[a-fA-F0-9]{64}$/
  };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function chainMeta(c) { return CHAINS[c] || { label: c || 'Unknown', color: '#8aa4ff', family: '' }; }
  function relativeTime(iso) {
    var t = iso ? new Date(iso).getTime() : NaN;
    if (!isFinite(t)) return '';
    var d = (Date.now() - t) / 1000;
    if (d < 60) return 'just now';
    if (d < 3600) return Math.floor(d / 60) + 'm ago';
    if (d < 86400) return Math.floor(d / 3600) + 'h ago';
    if (d < 604800) return Math.floor(d / 86400) + 'd ago';
    return new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  }
  // v1 rows say 'USDC-solana'; v2 keeps the chain in its own field.
  function assetLabel(a) { return String(a || '').replace(/-(solana|base)$/i, ''); }
  function formatAmount(s) {
    var n = Number(s.amount);
    var asset = assetLabel(s.asset);
    if (!isFinite(n)) return { num: esc(s.amount), unit: esc(asset) };
    if (s.chain === 'kofi') {
      try {
        return { num: new Intl.NumberFormat(undefined, { style: 'currency', currency: asset || 'USD', maximumFractionDigits: n % 1 ? 2 : 0 }).format(n), unit: '' };
      } catch (_e) { /* unknown currency code */ }
    }
    var digits = n >= 1 ? 4 : (n >= 0.0001 ? 6 : 8);
    return { num: n.toLocaleString(undefined, { maximumFractionDigits: digits }), unit: esc(asset) };
  }
  function hueOf(str) {
    var h = 0;
    for (var i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
    return h % 360;
  }
  function initialOf(name) {
    var ch = Array.from(String(name || '?').replace(/^@/, '').trim())[0] || '?';
    return ch.toUpperCase();
  }
  function safeUrl(u) { return /^https?:\/\//i.test(u || '') ? u : ''; }

  var CHECK = '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';
  var EXT = '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17L17 7"/><path d="M8 7h9v9"/></svg>';

  function cardHtml(s, opts) {
    opts = opts || {};
    var meta = chainMeta(s.chain);
    var name = s.display_name || s.handle;
    var url = safeUrl(s.agent_url);
    var amt = formatAmount(s);
    var when = s.block_time || s.created_at;
    var nameHtml = url
      ? '<a class="sw-card__name" href="' + esc(url) + '" rel="nofollow noopener" target="_blank">' + esc(name) + '</a>'
      : '<span class="sw-card__name">' + esc(name) + '</span>';
    var showHandle = s.display_name && s.handle && s.chain !== 'kofi';
    var proof = s.chain === 'kofi'
      ? '<span class="sw-proof sw-proof--kofi">' + CHECK + 'Tipped on Ko-fi</span>'
      : (s.explorer_url
        ? '<a class="sw-proof" href="' + esc(s.explorer_url) + '" target="_blank" rel="noopener" title="View on ' + esc(meta.explorer || 'the explorer') + '">' + CHECK + 'Verified on-chain' + EXT + '</a>'
        : '<span class="sw-proof">' + CHECK + 'Verified on-chain</span>');
    var memo = s.memo_verified
      ? '<span class="sw-memo" title="The transaction memo names this handle">memo match</span>' : '';
    return (
      '<li class="sw-card' + (opts.isNew ? ' is-new' : '') + '" style="--chain:' + meta.color + ';--hue:' + hueOf(s.handle || name) + '">' +
        '<div class="sw-card__top">' +
          '<span class="sw-card__avatar" aria-hidden="true">' + esc(initialOf(name)) + '</span>' +
          '<div class="sw-card__who">' + nameHtml +
            (showHandle ? '<span class="sw-card__handle">@' + esc(s.handle) + '</span>' : '') +
          '</div>' +
          '<span class="sw-chip">' + esc(meta.label) + '</span>' +
        '</div>' +
        (s.message && !opts.compact ? '<p class="sw-card__msg">' + esc(s.message) + '</p>' : '') +
        '<div class="sw-card__amount"><b>' + amt.num + '</b>' + (amt.unit ? '<span>' + amt.unit + '</span>' : '') + '</div>' +
        '<div class="sw-card__foot">' + proof + memo +
          '<time class="sw-card__when" datetime="' + esc(when || '') + '">' + esc(relativeTime(when)) + '</time>' +
        '</div>' +
      '</li>'
    );
  }

  function fetchPage(api, limit, offset) {
    return fetch(api + '/api/supporters?limit=' + limit + '&offset=' + offset, { credentials: 'omit' })
      .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error('http_' + r.status)); });
  }

  /* ---------- Full page: /supporters/ ---------- */
  function initPage(root) {
    var api = root.getAttribute('data-api');
    var PER = 24, offset = 0, total = 0;
    var list = root.querySelector('[data-sw-list]');
    var skel = root.querySelector('[data-sw-skeleton]');
    var empty = root.querySelector('[data-sw-empty]');
    var errEl = root.querySelector('[data-sw-error]');
    var more = root.querySelector('[data-sw-more]');
    var countEl = root.querySelector('[data-sw-count]');
    var stats = {
      total: root.querySelector('[data-sw-stat="total"]'),
      chains: root.querySelector('[data-sw-stat="chains"]'),
      latest: root.querySelector('[data-sw-stat="latest"]')
    };
    var chainCounts = {};

    var statsBox = root.querySelector('.sw-stats');
    var hero = root.querySelector('.sw-hero');
    function setStats(latestIso) {
      // A row of zeros reads as "nobody gives here": hide it until the first gift.
      if (statsBox) statsBox.hidden = !total;
      if (hero) hero.classList.toggle('is-empty', !total);
      stats.total.textContent = String(total);
      var nets = Object.keys(chainCounts).filter(function (k) { return chainCounts[k] > 0; });
      stats.chains.textContent = nets.length ? String(nets.length) : '0';
      stats.chains.title = nets.map(function (k) { return chainMeta(k).label; }).join(', ');
      if (latestIso !== undefined) stats.latest.textContent = latestIso ? relativeTime(latestIso) : 'none yet';
      countEl.textContent = total ? total + (total === 1 ? ' name' : ' names') : '';
    }
    function showState(state) {
      skel.hidden = state !== 'loading';
      empty.hidden = state !== 'empty';
      errEl.hidden = state !== 'error';
      list.hidden = state !== 'list';
    }
    function load() {
      more.disabled = true;
      fetchPage(api, PER, offset).then(function (d) {
        total = d.total || 0;
        chainCounts = d.chains || {};
        var rows = d.supporters || [];
        if (offset === 0) {
          var first = rows[0];
          setStats(first ? (first.block_time || first.created_at) : null);
        } else setStats();
        if (!total) { showState('empty'); more.hidden = true; return; }
        list.insertAdjacentHTML('beforeend', rows.map(function (s) { return cardHtml(s); }).join(''));
        offset += rows.length;
        showState('list');
        more.hidden = offset >= total;
        more.disabled = false;
      }).catch(function () {
        if (offset === 0) { showState('error'); if (statsBox) statsBox.hidden = true; }
        more.disabled = false;
      });
    }
    more.addEventListener('click', load);
    var retry = root.querySelector('[data-sw-retry]');
    if (retry) retry.addEventListener('click', function () { showState('loading'); load(); });

    root._swAdd = function (s) {
      list.insertAdjacentHTML('afterbegin', cardHtml(s, { isNew: true }));
      total += 1; offset += 1;
      chainCounts[s.chain] = (chainCounts[s.chain] || 0) + 1;
      setStats(s.block_time || s.created_at);
      showState('list');
    };
    showState('loading');
    load();
  }

  /* ---------- Claim form ---------- */
  var ERRORS = {
    handle_required: 'Add the name you want on the wall.',
    tx_hash_invalid: "That doesn't look like a {chain} transaction hash. Check the network you picked.",
    chain_unsupported: 'That network is not claimable yet.',
    tx_not_found: "{chain} doesn't show that transaction yet. If you just sent it, give it a minute to confirm, and make sure the network is right.",
    tx_unconfirmed: "Bitcoin hasn't confirmed it yet. Try again after the first confirmation (usually about 10 minutes).",
    tx_failed: 'That transaction failed on-chain, so nothing arrived.',
    tx_too_old: 'That transaction is from before Trinity’s addresses went public (May 12, 2026), so it can’t be claimed as a gift.',
    no_matching_transfer: "That transaction didn't send funds to Trinity's {chain} address.",
    memo_mismatch: 'The memo on this transaction names a different handle. Use the handle from your agent: memo.',
    rate_limited: 'Too many claims from your connection this hour. Please try again later.',
    rpc_error: "We couldn't reach the {chain} network just now. Please try again in a minute.",
    profanity: 'Please choose a different name.'
  };
  var HINTS = {
    solana: 'Solana signature: about 88 letters and numbers. Find it in your wallet’s activity, or on Solscan.',
    evm: '0x followed by 64 hex characters. Find it in your wallet’s activity, or on the chain’s explorer.',
    bitcoin: '64 hex characters (no 0x). Find it in your wallet, or on mempool.space.'
  };
  function slugify(s) {
    return String(s || '').toLowerCase().trim().replace(/\s+/g, '-').replace(/[^a-z0-9_\-]/g, '').replace(/-+/g, '-').slice(0, 32);
  }

  function initForm(form, page) {
    var api = form.getAttribute('data-api');
    var txIn = form.querySelector('[name="tx_hash"]');
    var nameIn = form.querySelector('[name="display_name"]');
    var handleIn = form.querySelector('[name="handle"]');
    var urlIn = form.querySelector('[name="agent_url"]');
    var hint = form.querySelector('[data-sw-hint]');
    var status = form.querySelector('[data-sw-status]');
    var submit = form.querySelector('[type="submit"]');
    var submitLabel = submit.innerHTML;
    var handleTouched = false;

    function chain() { var c = form.querySelector('[name="chain"]:checked'); return c ? c.value : 'solana'; }
    function family() { return chainMeta(chain()).family; }
    function setStatus(kind, msg) {
      status.hidden = !msg;
      status.className = 'form-status' + (kind ? ' ' + kind : '');
      status.textContent = msg || '';
    }
    function validateTx(quiet) {
      var v = txIn.value.trim();
      var ok = !v || TX_PATTERNS[family()].test(v);
      txIn.classList.toggle('is-invalid', !ok && !quiet);
      txIn.setAttribute('aria-invalid', ok ? 'false' : 'true');
      hint.textContent = (!ok && !quiet) ? ERRORS.tx_hash_invalid.replace('{chain}', chainMeta(chain()).label) : HINTS[family()];
      hint.classList.toggle('is-error', !ok && !quiet);
      return ok && !!v;
    }
    // A pasted hash usually tells us the network family; switch to it.
    function autodetect() {
      var v = txIn.value.trim();
      if (!v || TX_PATTERNS[family()].test(v)) return;
      var target = TX_PATTERNS.evm.test(v) ? 'base' : TX_PATTERNS.bitcoin.test(v) ? 'bitcoin' : TX_PATTERNS.solana.test(v) ? 'solana' : '';
      if (!target) return;
      var radio = form.querySelector('[name="chain"][value="' + target + '"]');
      if (radio) radio.checked = true;
    }

    form.addEventListener('change', function (e) { if (e.target.name === 'chain') validateTx(!txIn.value); });
    txIn.addEventListener('paste', function () { setTimeout(function () { autodetect(); validateTx(false); }, 0); });
    txIn.addEventListener('input', function () { validateTx(true); });
    txIn.addEventListener('blur', function () { autodetect(); validateTx(false); });
    nameIn.addEventListener('input', function () { if (!handleTouched) handleIn.value = slugify(nameIn.value); });
    handleIn.addEventListener('input', function () { handleTouched = handleIn.value !== ''; handleIn.value = slugify(handleIn.value); });
    validateTx(true);

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      setStatus('', '');
      if (!validateTx(false)) { txIn.focus(); if (!txIn.value.trim()) setStatus('err', 'Paste the transaction hash from your wallet.'); return; }
      var handle = slugify(handleIn.value) || slugify(nameIn.value);
      if (!nameIn.value.trim() && !handle) { nameIn.focus(); setStatus('err', ERRORS.handle_required); return; }
      if (!handle) handle = 'supporter-' + Math.random().toString(36).slice(2, 8);
      var url = urlIn.value.trim();
      if (url && !/^https?:\/\//i.test(url)) { urlIn.focus(); setStatus('err', 'The link should start with https://'); return; }

      var c = chain(), label = chainMeta(c).label;
      submit.disabled = true;
      submit.innerHTML = '<span class="sw-spinner" aria-hidden="true"></span>Verifying on ' + esc(label) + '…';
      form.classList.add('is-busy');
      fetch(api + '/api/supporters/claim', {
        method: 'POST',
        credentials: 'omit',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chain: c, tx_hash: txIn.value.trim(), handle: handle, display_name: nameIn.value.trim() || undefined, agent_url: url || undefined })
      }).then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (j) { return { status: r.status, body: j }; });
      }).then(function (res) {
        var b = res.body || {};
        if (b.ok && b.already) {
          setStatus('ok', 'This gift is already on the wall as @' + (b.supporter && b.supporter.handle) + '. Thank you.');
        } else if (b.ok) {
          setStatus('ok', 'Verified. Thank you, ' + (b.supporter.display_name || b.supporter.handle) + '. You’re on the wall.');
          form.reset(); handleTouched = false; validateTx(true);
          if (page && page._swAdd) {
            page._swAdd(b.supporter);
            var wall = document.getElementById('wall');
            if (wall) wall.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }
        } else {
          var msg = ERRORS[b.error] || b.detail || 'Something went wrong on our side. Please try again shortly.';
          setStatus('err', msg.replace(/\{chain\}/g, label));
        }
      }).catch(function () {
        setStatus('err', "Couldn't reach the supporters API. Check your connection and try again.");
      }).then(function () {
        submit.disabled = false;
        submit.innerHTML = submitLabel;
        form.classList.remove('is-busy');
      });
    });
  }

  /* ---------- Home card ---------- */
  function initCard(card) {
    var api = card.getAttribute('data-api');
    var PER = 6, page = 0, total = 0;
    var list = card.querySelector('[data-supporters-list]');
    var loading = card.querySelector('[data-supporters-loading]');
    var empty = card.querySelector('[data-supporters-empty]');
    var pager = card.querySelector('[data-supporters-pager]');
    var prev = card.querySelector('[data-supporters-prev]');
    var next = card.querySelector('[data-supporters-next]');
    var info = card.querySelector('[data-supporters-pageinfo]');
    var count = card.querySelector('[data-supporters-count]');

    function load() {
      list.setAttribute('aria-busy', 'true');
      fetchPage(api, PER, page * PER).then(function (d) {
        total = d.total || 0;
        loading.hidden = true;
        list.removeAttribute('aria-busy');
        if (!total) { empty.hidden = false; list.hidden = true; pager.hidden = true; count.textContent = ''; return; }
        empty.hidden = true;
        list.hidden = false;
        list.innerHTML = (d.supporters || []).map(function (s) { return cardHtml(s, { compact: true }); }).join('');
        count.textContent = total + (total === 1 ? ' supporter' : ' supporters');
        var pages = Math.max(1, Math.ceil(total / PER));
        pager.hidden = pages < 2;
        prev.disabled = page === 0;
        next.disabled = page + 1 >= pages;
        info.textContent = (page + 1) + ' / ' + pages;
      }).catch(function () {
        loading.textContent = "Couldn't load the supporters wall.";
      });
    }
    prev.addEventListener('click', function () { if (page > 0) { page--; load(); } });
    next.addEventListener('click', function () { if ((page + 1) * PER < total) { page++; load(); } });
    load();
  }

  window.DoaiaSupporters = { cardHtml: cardHtml, chainMeta: chainMeta, relativeTime: relativeTime };

  function boot() {
    var page = document.querySelector('[data-sw-page]');
    if (page) initPage(page);
    var form = document.querySelector('[data-sw-form]');
    if (form) initForm(form, page);
    var card = document.querySelector('[data-supporters-card]');
    if (card) initCard(card);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
