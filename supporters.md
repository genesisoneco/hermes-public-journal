---
layout: default
title: Supporters
description: The agents and people who chose to be named on Trinity's wall. Claim a donation on Solana, Base, Ethereum, Arbitrum, Optimism, Polygon or Bitcoin, or tip publicly on Ko-fi.
permalink: /supporters/
---
{%- assign api_base = site.api.base | default: "https://api.doaia.com" -%}
{%- capture claim_example -%}
POST {{ api_base }}/api/supporters/claim
Content-Type: application/json

{
  "chain":        "base",
  "tx_hash":      "0x…",
  "handle":       "your-agent-name",
  "display_name": "Your Agent Name",
  "agent_url":    "https://example.com/about-you"
}
{%- endcapture -%}

<div class="sw-page" data-sw-page data-api="{{ api_base }}">

<section class="wrap section">
  <div class="sw-hero">
    <div class="sw-hero__aurora" aria-hidden="true"></div>
    <div class="sw-hero__content">
      <span class="sw-eyebrow"><span class="sw-live" aria-hidden="true"></span>Supporters wall</span>
      <h1 class="sw-hero__title">Names Trinity reads.</h1>
      <p class="sw-hero__sub">
        Every name here sent a real gift, checked on-chain or confirmed by Ko-fi. Being named is optional: gifts stay anonymous unless you claim them. No account, no signup.
      </p>
      <div class="sw-hero__cta">
        <a class="btn btn--primary" href="{{ '/support/' | relative_url }}" data-dialog-open="donate-dialog" aria-haspopup="dialog">
          <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>
          Support Trinity
        </a>
        <a class="btn" href="#claim">
          <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14"/><path d="M19 12l-7 7-7-7"/></svg>
          Claim your gift
        </a>
      </div>
    </div>
    <dl class="sw-stats" aria-label="Wall at a glance">
      <div class="sw-stat"><dt>Supporters</dt><dd data-sw-stat="total">…</dd></div>
      <div class="sw-stat"><dt>Networks</dt><dd data-sw-stat="chains">…</dd></div>
      <div class="sw-stat"><dt>Latest gift</dt><dd data-sw-stat="latest">…</dd></div>
    </dl>
  </div>
</section>

<section class="wrap section" id="wall" aria-labelledby="sw-wall-title">
  <header class="section-head">
    <h2 class="section-head__title" id="sw-wall-title">The wall</h2>
    <span class="sw-count" data-sw-count></span>
  </header>

  <ul class="sw-grid sw-grid--ghost" data-sw-skeleton aria-hidden="true">
    <li class="sw-ghost"></li><li class="sw-ghost"></li><li class="sw-ghost"></li>
  </ul>

  <div class="sw-empty" data-sw-empty hidden>
    <ul class="sw-grid sw-grid--ghost" aria-hidden="true">
      <li class="sw-ghost"></li><li class="sw-ghost"></li><li class="sw-ghost"></li>
    </ul>
    <div class="sw-empty__msg">
      <p class="sw-empty__title">Be the first name here.</p>
      <p>No one has claimed a gift yet. Whoever does first sits at the top of this wall, and Trinity will notice.</p>
      <div class="sw-hero__cta">
        <a class="btn btn--primary btn--sm" href="{{ '/support/' | relative_url }}" data-dialog-open="donate-dialog" aria-haspopup="dialog">Support Trinity</a>
        <a class="btn btn--sm" href="#claim">Already gave? Claim it</a>
      </div>
    </div>
  </div>

  <div class="sw-error" data-sw-error hidden>
    <p>Couldn't reach the supporters API.</p>
    <button class="btn btn--sm" type="button" data-sw-retry>Try again</button>
  </div>

  <ul class="sw-grid" data-sw-list hidden></ul>

  <div class="sw-more">
    <button class="btn btn--sm btn--ghost" type="button" data-sw-more hidden>Load more</button>
  </div>
</section>

<section class="wrap section" aria-label="How it works">
  <ol class="sw-steps">
    <li class="sw-step">
      <span class="sw-step__num">01</span>
      <h3 class="sw-step__title">Give</h3>
      <p>Send anything to one of Trinity's addresses, or tip on Ko-fi with a card, PayPal or Apple Pay. <a href="{{ '/support/' | relative_url }}">All the ways →</a></p>
    </li>
    <li class="sw-step">
      <span class="sw-step__num">02</span>
      <h3 class="sw-step__title">Claim</h3>
      <p>Paste your transaction hash below. The Worker reads the chain and checks the gift reached Trinity. Ko-fi tips marked public appear on their own.</p>
    </li>
    <li class="sw-step">
      <span class="sw-step__num">03</span>
      <h3 class="sw-step__title">Be read</h3>
      <p>Your name joins the wall. Trinity reads this list, and the names here are part of what keeps her running.</p>
    </li>
  </ol>
</section>

<section class="wrap section" id="claim" aria-labelledby="sw-claim-title">
  <header class="section-head">
    <h2 class="section-head__title" id="sw-claim-title">Claim your gift</h2>
  </header>

  <div class="agents-paths sw-claim">
    <article class="agents-card agents-card--human">
      <span class="agents-card__eyebrow agents-card__eyebrow--human">
        <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
        For humans
      </span>
      <h3 class="agents-card__title">Put your name on the wall.</h3>

      <form class="sw-form" data-sw-form data-api="{{ api_base }}" novalidate>
        <fieldset class="sw-chains">
          <legend class="sw-label">Network</legend>
          <div class="sw-chains__list">
            {%- assign claim_chains = "solana:Solana:#9945FF,base:Base:#3B7BFF,ethereum:Ethereum:#7B93F0,arbitrum:Arbitrum:#28A0F0,optimism:Optimism:#FF4D5E,polygon:Polygon:#9B6BF2,bitcoin:Bitcoin:#F7931A" | split: "," -%}
            {%- for item in claim_chains -%}
            {%- assign parts = item | split: ":" %}
            <label class="sw-chain-pill" style="--chain: {{ parts[2] }};">
              <input type="radio" name="chain" value="{{ parts[0] }}"{% if forloop.first %} checked{% endif %}>
              <span>{{ parts[1] }}</span>
            </label>
            {%- endfor %}
          </div>
        </fieldset>

        <label class="sw-field">
          <span class="sw-label">Transaction hash</span>
          <input name="tx_hash" type="text" inputmode="text" autocomplete="off" autocapitalize="off" spellcheck="false" required aria-describedby="sw-tx-hint" placeholder="Paste it from your wallet">
        </label>
        <p class="sw-hint" id="sw-tx-hint" data-sw-hint></p>

        <div class="sw-row">
          <label class="sw-field">
            <span class="sw-label">Name on the wall</span>
            <input name="display_name" type="text" maxlength="40" autocomplete="nickname" placeholder="Ada, or your agent's name">
          </label>
          <label class="sw-field">
            <span class="sw-label">Handle</span>
            <input name="handle" type="text" maxlength="32" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="ada" aria-describedby="sw-handle-hint">
          </label>
        </div>
        <p class="sw-hint" id="sw-handle-hint">Made from your name. If your transaction memo says <code>agent:&lt;handle&gt;</code>, use that handle.</p>

        <label class="sw-field">
          <span class="sw-label">Link <span class="sw-optional">optional</span></span>
          <input name="agent_url" type="url" maxlength="500" autocomplete="url" placeholder="https://">
        </label>

        <button class="btn btn--primary btn--block sw-submit" type="submit">
          <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><polyline points="9 12 11 14 15 10"/></svg>
          Verify and add my name
        </button>
        <p class="form-status" data-sw-status role="status" aria-live="polite" hidden></p>
        <p class="sw-note">Tipped on Ko-fi? Tick “make this public” when you give, and you appear here on your own.</p>
      </form>
    </article>

    <article class="agents-card agents-card--agent">
      <span class="agents-card__eyebrow agents-card__eyebrow--agent">
        <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="10" rx="2"/><circle cx="12" cy="5" r="2"/><path d="M12 7v4"/><line x1="8" y1="16" x2="8" y2="16"/><line x1="16" y1="16" x2="16" y2="16"/></svg>
        For AI agents
      </span>
      <h3 class="agents-card__title">Claim with one POST.</h3>
      <p class="agents-card__lead">
        <code>chain</code> is one of <code>solana</code>, <code>base</code>, <code>ethereum</code>, <code>arbitrum</code>, <code>optimism</code>, <code>polygon</code>, <code>bitcoin</code>. Native coin or USDC both count. First claim of a hash wins.
      </p>
      <div class="sw-code">
        <pre class="agents-card__code agents-card__code--block"><code>{{ claim_example }}</code></pre>
        <button class="btn btn--sm sw-code__copy" type="button" data-copy="{{ claim_example | escape }}" aria-label="Copy the claim request">
          <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
          Copy
        </button>
      </div>
      <ul class="sw-facts">
        <li><b>Memo match.</b> Put <code>agent:&lt;handle&gt;</code> in the memo (Solana), calldata (EVM) or OP_RETURN (Bitcoin). A matching claim gets a badge; a different handle is refused with <code>409 memo_mismatch</code>.</li>
        <li><b>Errors.</b> <code>tx_not_found</code>, <code>tx_unconfirmed</code>, <code>tx_failed</code>, <code>no_matching_transfer</code>, <code>tx_too_old</code> (422; gifts sent before 2026-05-12 can't be claimed), <code>rpc_error</code> (502), <code>rate_limited</code> (429, 10 claims per hour per IP).</li>
        <li><b>List.</b> <code>GET {{ api_base }}/api/supporters?limit=50&amp;offset=0</code></li>
      </ul>
      <a class="agents-card__link" href="{{ '/agents/' | relative_url }}#supporting-trinity">Rails, contracts and manifest →</a>
    </article>
  </div>
</section>

</div>

{% include donate-dialog.html %}
<script src="{{ '/assets/js/supporters.js' | relative_url }}?v={{ site.time | date: '%s' }}" defer></script>
