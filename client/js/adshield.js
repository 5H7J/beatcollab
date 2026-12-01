(function () {
  if (window.__beatCollabAdShield) {
    return;
  }
  window.__beatCollabAdShield = true;

  var GATE_ID = 'bc-adshield-gate';
  var WHITELIST_KEY = 'bc-adshield-whitelist-until';
  var BAIT_DELAY_MS = 160;
  var SCRIPT_CHECK_DELAY_MS = 2500;
  var WAIT_SECONDS = 60;
  var WHITELIST_MS = 5 * 60 * 1000;
  var adState = window.beatCollabAds = window.beatCollabAds || {
    requested: 0,
    loaded: 0,
    failed: 0
  };
  var detectedReasons = [];
  var countdown = WAIT_SECONDS;
  var countdownInterval = null;
  var unlocked = false;

  function getWhitelistUntil() {
    try {
      if (!window.localStorage) {
        return 0;
      }
      return Number(window.localStorage.getItem(WHITELIST_KEY) || 0);
    } catch (error) {
      return 0;
    }
  }

  function isWhitelisted() {
    return getWhitelistUntil() > Date.now();
  }

  function setWhitelist() {
    try {
      if (window.localStorage) {
        window.localStorage.setItem(WHITELIST_KEY, String(Date.now() + WHITELIST_MS));
      }
    } catch (error) {
      // Ignore storage issues.
    }
  }

  function addReason(reason) {
    if (isWhitelisted()) {
      return;
    }
    if (detectedReasons.indexOf(reason) === -1) {
      detectedReasons.push(reason);
    }
    renderGate();
  }

  function looksBlocked(node) {
    var style = window.getComputedStyle(node);
    if (!style) {
      return false;
    }

    return (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      style.opacity === '0' ||
      node.offsetParent === null ||
      node.offsetWidth === 0 ||
      node.offsetHeight === 0 ||
      node.clientWidth === 0 ||
      node.clientHeight === 0
    );
  }

  function runBaitDetection() {
    var bait = document.createElement('div');
    bait.className = [
      'pub_300x250',
      'pub_300x250m',
      'pub_728x90',
      'text-ad',
      'textAd',
      'text_ad',
      'text-ads',
      'text-ad-links',
      'ad-unit',
      'ad-zone',
      'adsbox',
      'ads',
      'ad-placement',
      'doubleclick',
      'ad-placeholder'
    ].join(' ');
    bait.setAttribute('aria-hidden', 'true');
    bait.style.cssText = [
      'position:absolute!important',
      'left:-9999px!important',
      'top:-9999px!important',
      'width:1px!important',
      'height:1px!important',
      'pointer-events:none!important'
    ].join(';');

    document.body.appendChild(bait);

    window.setTimeout(function () {
      if (looksBlocked(bait)) {
        addReason('bait-hidden');
      }

      if (bait.parentNode) {
        bait.parentNode.removeChild(bait);
      }
    }, BAIT_DELAY_MS);
  }

  function releaseGate() {
    unlocked = true;
    setWhitelist();
    var gate = document.getElementById(GATE_ID);
    if (gate) {
      gate.classList.add('is-unlocked');
      gate.classList.remove('is-visible');
    }
    document.body.classList.remove('bc-adshield-lock');
    if (countdownInterval) {
      window.clearInterval(countdownInterval);
      countdownInterval = null;
    }
  }

  function updateGateCopy(gate) {
    var timerNode = gate.querySelector('[data-adshield-timer]');
    var textNode = gate.querySelector('[data-adshield-text]');
    var buttonNode = gate.querySelector('[data-adshield-button]');

    if (timerNode) {
      timerNode.textContent = String(Math.max(countdown, 0)).padStart(2, '0');
    }

    if (countdown > 0) {
      if (textNode) {
        textNode.textContent = 'Please turn-off adblocker, it really helps us. If you keep it on, you can still play in ' + countdown + ' second' + (countdown === 1 ? '' : 's') + '.';
      }
      if (buttonNode) {
        buttonNode.disabled = true;
        buttonNode.textContent = 'Wait ' + countdown + 's';
      }
      return;
    }

    if (textNode) {
      textNode.textContent = 'You can play now even if adblock is still on, but turning it off really helps us.';
    }
    if (buttonNode) {
      buttonNode.disabled = false;
      buttonNode.textContent = 'Continue to BeatCollab';
    }
  }

  function createGate() {
    var gate = document.createElement('aside');
    gate.id = GATE_ID;
    gate.className = 'bc-adshield bc-adshield--gate';
    gate.setAttribute('role', 'dialog');
    gate.setAttribute('aria-modal', 'true');
    gate.setAttribute('aria-live', 'polite');
    gate.innerHTML = [
      '<div class="bc-adshield__backdrop"></div>',
      '<div class="bc-adshield__panel">',
      '<div class="bc-adshield__glow" aria-hidden="true"></div>',
      '<div class="bc-adshield__content">',
      '<div class="bc-adshield__eyebrow">BeatCollab Support</div>',
      '<div class="bc-adshield__timer"><span data-adshield-timer>60</span>s</div>',
      '<h2 class="bc-adshield__title">Ad blocker detected</h2>',
      '<p class="bc-adshield__text" data-adshield-text></p>',
      '<button type="button" class="btn btn-primary bc-adshield__button" data-adshield-button disabled>Wait 60s</button>',
      '</div>',
      '</div>'
    ].join('');

    document.body.appendChild(gate);

    var continueButton = gate.querySelector('[data-adshield-button]');
    if (continueButton) {
      continueButton.addEventListener('click', function () {
        if (countdown <= 0) {
          releaseGate();
        }
      });
    }

    updateGateCopy(gate);
    return gate;
  }

  function renderGate() {
    if (!detectedReasons.length || !document.body || unlocked || isWhitelisted()) {
      return;
    }

    document.body.classList.add('bc-adshield-lock');
    var gate = document.getElementById(GATE_ID) || createGate();
    gate.dataset.reasons = detectedReasons.join(',');
    gate.classList.add('is-visible');

    if (!countdownInterval) {
      countdownInterval = window.setInterval(function () {
        countdown -= 1;
        updateGateCopy(gate);
        if (countdown <= 0) {
          window.clearInterval(countdownInterval);
          countdownInterval = null;
        }
      }, 1000);
    }
  }

  function checkRemoteScripts() {
    if (adState.requested > 0 && adState.loaded === 0) {
      addReason(adState.failed > 0 ? 'script-error' : 'script-blocked');
    }
  }

  function boot() {
    if (isWhitelisted()) {
      return;
    }
    runBaitDetection();
    window.setTimeout(checkRemoteScripts, SCRIPT_CHECK_DELAY_MS);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
