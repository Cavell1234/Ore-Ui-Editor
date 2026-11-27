(() => {
  // Filters LAN + friend worlds at the data level (the engine facets the
  // Play screen subscribes to), so the game itself rebuilds the grid,
  // the page count and the "Worlds (N)" counter.
  //
  // Facets used by the Play screen (index-*.js):
  //   vanilla.lanWorldList     -> { lanWorlds: [...] }
  //   vanilla.friendworldlist  -> { friendWorlds: [...] }

  const FILTERED_FACETS = {
    "vanilla.lanWorldList": "lanWorlds",
    "vanilla.friendworldlist": "friendWorlds",
  };
  const UPDATE_PREFIX = "facet:updated:";
  const LAN_FACET = "vanilla.lanWorldList";
  const INPUT_FACET_EVENT = "facet:updated:core.input"; // read-only: swapABButtons
  const GAMEPAD_EVENTS = {
    "engine:gamepad:onPress": "press",
    "engine:gamepad:onRelease": "release",
    "engine:gamepad:onLongPress": "longpress",
  };

  // Class names from the current game version. Only used as a first guess:
  // if an update renames them, they are found by scanning the stylesheets.
  const KNOWN = {
    buttonSlot: "f2626fe85bf29e6a9fd2", // wrapper of each "Create new world"/"Import world" button
    focusMarker: "c6f59fe283487df5f5e4", // added to the element that has controller/keyboard focus
  };

  let hideWorlds = true;
  let lastToggleTime = 0;
  let swapABButtons = false;

  // facetName -> last raw value received from the engine
  const lastRawValues = new Map();
  // facetName -> Set of { original, wrapper, context }  (filtered facets only)
  const subscriptions = new Map();
  // eventName -> Array of { original, wrapper, context }  (every wrapped event)
  const wrappedHandlers = new Map();

  // Set later by the button code; decides whether a controller event is
  // consumed by the toggle (true) or passed on to the game (false).
  let onGamepadEvent = () => false;

  const getFilteredFacetName = (eventName) => {
    if (typeof eventName !== "string" || eventName.indexOf(UPDATE_PREFIX) !== 0) return null;
    const facetName = eventName.slice(UPDATE_PREFIX.length);
    return Object.prototype.hasOwnProperty.call(FILTERED_FACETS, facetName) ? facetName : null;
  };

  const filterValue = (facetName, raw) => {
    if (!hideWorlds || raw == null || typeof raw !== "object") return raw;
    const key = FILTERED_FACETS[facetName];
    // Inherit everything from the engine object, shadow only the world list.
    const filtered = Object.create(raw);
    Object.defineProperty(filtered, key, {
      value: [],
      enumerable: true,
      configurable: true,
      writable: true,
    });
    return filtered;
  };

  const reemitAll = () => {
    subscriptions.forEach((entries, facetName) => {
      if (!lastRawValues.has(facetName)) return;
      const raw = lastRawValues.get(facetName);
      entries.forEach((entry) => {
        try {
          entry.original.call(entry.context, filterValue(facetName, raw));
        } catch (error) {
          console.warn(`[LAN filter] re-emit failed for ${facetName}: ${error}`);
        }
      });
    });
  };

  // One decision per engine dispatch: the same event goes to several game
  // handlers, all of them must be either consumed or passed on together.
  let dispatchDecision = null;
  const clearDecisionSoon = () => {
    const clear = () => {
      dispatchDecision = null;
    };
    if (typeof Promise === "function") Promise.resolve().then(clear);
    else window.setTimeout(clear, 0);
  };
  const decideGamepad = (kind, code) => {
    const key = `${kind}:${code}`;
    if (dispatchDecision && dispatchDecision.key === key) return dispatchDecision.consume;
    let consume = false;
    try {
      consume = Boolean(onGamepadEvent(kind, code));
    } catch (error) {
      console.warn(`[LAN filter] gamepad handling failed: ${error}`);
    }
    dispatchDecision = { key, consume };
    clearDecisionSoon();
    return consume;
  };

  const makeWrapper = (eventName, callback) => {
    const facetName = getFilteredFacetName(eventName);
    if (facetName) {
      return function (value, ...rest) {
        lastRawValues.set(facetName, value);
        return callback.call(this, filterValue(facetName, value), ...rest);
      };
    }
    if (eventName === INPUT_FACET_EVENT) {
      return function (value, ...rest) {
        if (value && typeof value === "object" && "swapABButtons" in value) {
          swapABButtons = Boolean(value.swapABButtons);
        }
        return callback.call(this, value, ...rest);
      };
    }
    const kind = GAMEPAD_EVENTS[eventName];
    if (kind) {
      return function (...args) {
        if (decideGamepad(kind, args[0])) return undefined;
        return callback.apply(this, args);
      };
    }
    return null;
  };

  const patchEngine = (engine) => {
    if (!engine || engine.__lanFilterPatched) return;
    const originalOn = engine.on;
    const originalOff = engine.off;
    if (typeof originalOn !== "function" || typeof originalOff !== "function") return;

    engine.on = function (eventName, callback, context) {
      const wrapper = typeof callback === "function" ? makeWrapper(eventName, callback) : null;
      if (!wrapper) return originalOn.apply(this, arguments);

      const entry = { original: callback, wrapper, context };
      if (!wrappedHandlers.has(eventName)) wrappedHandlers.set(eventName, []);
      wrappedHandlers.get(eventName).push(entry);

      const facetName = getFilteredFacetName(eventName);
      if (facetName) {
        if (!subscriptions.has(facetName)) subscriptions.set(facetName, new Set());
        subscriptions.get(facetName).add(entry);
      }
      return originalOn.call(this, eventName, wrapper, context);
    };

    engine.off = function (eventName, callback, context) {
      const entries = wrappedHandlers.get(eventName);
      if (entries && typeof callback === "function") {
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          if (entry.original === callback && entry.context === context) {
            entries.splice(i, 1);
            const facetName = getFilteredFacetName(eventName);
            if (facetName && subscriptions.has(facetName)) subscriptions.get(facetName).delete(entry);
            return originalOff.call(this, eventName, entry.wrapper, context);
          }
        }
      }
      return originalOff.apply(this, arguments);
    };

    engine.__lanFilterPatched = true;
  };

  // The engine is injected before page scripts; fall back to a setter trap
  // just in case it appears later.
  if (window.engine) {
    patchEngine(window.engine);
  } else {
    let engineRef;
    try {
      Object.defineProperty(window, "engine", {
        configurable: true,
        enumerable: true,
        get: () => engineRef,
        set: (value) => {
          engineRef = value;
          patchEngine(value);
        },
      });
    } catch (error) {
      console.warn(`[LAN filter] could not hook window.engine: ${error}`);
    }
  }

  // ---------- Toggle button ----------
  //
  // Robust against game updates:
  //  - Shown only while the Play screen is subscribed to the LAN world feed.
  //    If Mojang renames the feeds, nothing is filtered and no button shows,
  //    so worlds can never get stuck hidden.
  //  - Looks: theme CSS variables (--pressableElevated...), no hashed classes.
  //  - Placement: inside the "Create new world" row, found by known class or
  //    by scanning the stylesheets. If the row can't be found, a floating
  //    button is used instead, so it is always possible to turn the filter off.
  //
  // Controller / keyboard: the game's focus tree is React-internal, so the
  // toggle has its own focus. Pressing Left on the leftmost game button of
  // the row moves focus onto the toggle; A/Enter toggles; Right goes back;
  // Left/Up/Down/B leave it and continue in the game as usual.

  const slot = document.createElement("div");
  slot.id = "ore-lanf-slot";

  const button = document.createElement("div");
  button.id = "ore-lanf-button";
  button.setAttribute("role", "button");

  const label = document.createElement("div");
  label.className = "ore-lanf-label";
  button.appendChild(label);
  slot.appendChild(button);

  let spacer = null;

  const remProbe = document.createElement("div");
  remProbe.id = "ore-lanf-rem-probe";

  let isHovered = false;
  let isPressed = false;
  let hasVirtualFocus = false;
  let compactLevel = -1;
  let mode = "hidden"; // "row" | "floating" | "hidden"
  let currentRow = null;
  let currentSlotClass = null;

  const LABELS = [
    (on) => `Hide LAN + Friends: ${on ? "ON" : "OFF"}`, // wide
    (on) => `LAN + Friends: ${on ? "ON" : "OFF"}`,      // narrow
    (on) => `LAN+F: ${on ? "ON" : "OFF"}`,              // very narrow (phones)
  ];

  const render = () => {
    button.className = [
      "ore-lanf-button",
      hideWorlds ? "is-primary" : "is-secondary",
      isHovered && !isPressed && !hasVirtualFocus ? "is-hovered" : "",
      hasVirtualFocus && !isPressed ? "is-focused" : "",
      isPressed ? "is-pressed" : "",
    ].filter(Boolean).join(" ");
    slot.className = slot.className.split(" ").filter((c) => c && c.indexOf("ore-lanf-mode-") !== 0)
      .concat(`ore-lanf-mode-${mode}`).join(" ");

    const text = LABELS[Math.max(0, compactLevel)](hideWorlds);
    if (label.textContent !== text) label.textContent = text;

    button.setAttribute("aria-pressed", String(hideWorlds));
    button.setAttribute(
      "aria-label",
      hideWorlds
        ? "LAN and friend worlds are hidden; press to show them"
        : "LAN and friend worlds are shown; press to hide them"
    );
  };

  // ----- Stylesheet scanning (fallback when class names change) -----

  const forEachSimpleRule = (visit) => {
    try {
      const sheets = document.styleSheets || [];
      for (let i = 0; i < sheets.length; i++) {
        let rules;
        try {
          rules = sheets[i].cssRules || sheets[i].rules;
        } catch (error) {
          continue;
        }
        if (!rules) continue;
        for (let j = 0; j < rules.length; j++) {
          const rule = rules[j];
          if (rule && typeof rule.selectorText === "string" && rule.style) {
            visit(rule.selectorText.trim(), rule.style);
          }
        }
      }
    } catch (error) {
      // styleSheets API not available: only the known classes are used.
    }
  };

  let scanResult = null;
  let scanAttempts = 0;
  const scanStylesheets = () => {
    if (scanResult && (scanResult.slotClasses.length > 0 || scanAttempts >= 20)) return scanResult;
    scanAttempts++;
    const slotClasses = [];
    const focusMarkers = [];
    forEachSimpleRule((selector, style) => {
      // Header button wrapper: `.xxxx{flex:1;max-width:25.6rem}`
      if (/^\.[A-Za-z0-9_-]+$/.test(selector)) {
        const maxWidth = String(style.maxWidth || "").replace(/\s/g, "");
        const flexGrow = String(style.flexGrow || "").trim();
        const flex = String(style.flex || "").trim();
        if (maxWidth === "25.6rem" && (flexGrow === "1" || /^1(\s|$)/.test(flex))) {
          slotClasses.push(selector.slice(1));
        }
      }
      // Focus marker: `.focused .focusFrame{opacity:1}` (only rule of this shape)
      const pair = /^\.([A-Za-z0-9_-]+) \.[A-Za-z0-9_-]+$/.exec(selector);
      if (pair && String(style.opacity || "").trim() === "1" && style.length === 1) {
        focusMarkers.push(pair[1]);
      }
    });
    scanResult = { slotClasses, focusMarkers };
    return scanResult;
  };

  const withKnown = (known, found) => {
    const list = [known];
    found.forEach((c) => {
      if (list.indexOf(c) === -1) list.push(c);
    });
    return list;
  };

  // ----- Finding the button row -----

  const findButtonRow = () => {
    const classes = withKnown(KNOWN.buttonSlot, scanStylesheets().slotClasses);
    for (let i = 0; i < classes.length; i++) {
      const nativeSlots = document.querySelectorAll(`.${classes[i]}`);
      for (let j = 0; j < nativeSlots.length; j++) {
        const nativeSlot = nativeSlots[j];
        if (nativeSlot === slot || slot.contains(nativeSlot)) continue;
        if (nativeSlot.parentElement) return { row: nativeSlot.parentElement, slotClass: classes[i] };
      }
    }
    return null;
  };

  const makeSpacer = (row, slotClass) => {
    // Copy the game's own spacer between its buttons, whatever its class is.
    const children = Array.from(row.children);
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (child === slot || child === spacer || child.classList.contains(slotClass)) continue;
      const copy = child.cloneNode(false);
      copy.id = "ore-lanf-spacer";
      return copy;
    }
    const fallback = document.createElement("div");
    fallback.id = "ore-lanf-spacer";
    fallback.className = "ore-lanf-spacer-fallback";
    return fallback;
  };

  const isPlayScreenOpen = () => {
    const entries = subscriptions.get(LAN_FACET);
    return Boolean(entries && entries.size > 0);
  };

  const detach = () => {
    if (slot.parentNode) slot.parentNode.removeChild(slot);
    if (spacer && spacer.parentNode) spacer.parentNode.removeChild(spacer);
  };

  const getRemPx = () => {
    if (!remProbe.parentNode && document.body) document.body.appendChild(remProbe);
    const px = remProbe.offsetWidth / 10;
    return px > 0 ? px : 10;
  };

  const updateCompactLevel = () => {
    const widthRem = slot.offsetWidth / getRemPx();
    if (!(widthRem > 0)) return;
    const level = widthRem >= 24 ? 0 : widthRem >= 19 ? 1 : 2;
    if (level !== compactLevel) {
      compactLevel = level;
      render();
    }
  };

  const setMode = (next) => {
    if (mode === next) return;
    mode = next;
    compactLevel = -1;
    render();
  };

  // ----- Controller / keyboard focus -----

  let savedGameFocus = null; // { element, marker } of the game button we took focus from

  const getFocusMarkers = () => withKnown(KNOWN.focusMarker, scanStylesheets().focusMarkers);

  // The game button right next to the toggle (normally "Create new world").
  const getNeighbourSlot = () => {
    if (mode !== "row" || !currentRow || !currentSlotClass) return null;
    const children = Array.from(currentRow.children);
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (child !== slot && child.classList.contains(currentSlotClass)) return child;
    }
    return null;
  };

  const findGameFocusIn = (container) => {
    if (!container) return null;
    const markers = getFocusMarkers();
    for (let i = 0; i < markers.length; i++) {
      const marker = markers[i];
      const element = container.classList.contains(marker) ? container : container.querySelector(`.${marker}`);
      if (element) return { element, marker };
    }
    return null;
  };

  const enterVirtualFocus = () => {
    const found = findGameFocusIn(getNeighbourSlot());
    if (!found) return false;
    savedGameFocus = found;
    // Hide the game's focus frame while the toggle has focus.
    found.element.classList.remove(found.marker);
    hasVirtualFocus = true;
    isPressed = false;
    render();
    return true;
  };

  const exitVirtualFocus = () => {
    if (!hasVirtualFocus) return;
    hasVirtualFocus = false;
    isPressed = false;
    if (savedGameFocus && savedGameFocus.element.isConnected &&
        !savedGameFocus.element.classList.contains(savedGameFocus.marker)) {
      savedGameFocus.element.classList.add(savedGameFocus.marker);
    }
    savedGameFocus = null;
    render();
  };

  const keepVirtualFocusValid = () => {
    if (!hasVirtualFocus) return;
    if (mode !== "row" || !savedGameFocus || !savedGameFocus.element.isConnected) {
      exitVirtualFocus();
      return;
    }
    // If the game re-rendered and put its focus frame back, hide it again.
    if (savedGameFocus.element.classList.contains(savedGameFocus.marker)) {
      savedGameFocus.element.classList.remove(savedGameFocus.marker);
    }
  };

  // Gamepad button codes (engine:gamepad:*), from the game's input map.
  const PAD = { A: 0, B: 1, UP: 4, DOWN: 5, LEFT: 6, RIGHT: 7 };
  const consumedCodes = new Set(); // presses we consumed: consume their release too

  const handleNavInput = (kind, code) => {
    const confirm = swapABButtons ? PAD.B : PAD.A;

    if (kind !== "press") {
      if (!consumedCodes.has(code)) return false;
      if (kind === "release") {
        consumedCodes.delete(code);
        if (hasVirtualFocus && code === confirm && isPressed) {
          isPressed = false;
          render();
          toggleFilter(true);
        }
      }
      return true;
    }

    if (hasVirtualFocus) {
      if (code === confirm) {
        isPressed = true;
        render();
        consumedCodes.add(code);
        return true;
      }
      if (code === PAD.RIGHT) {
        exitVirtualFocus(); // back to the game button on the right
        consumedCodes.add(code);
        return true;
      }
      // Left / Up / Down / Back / anything else: leave the toggle and let the
      // game handle the input from its own focused button.
      exitVirtualFocus();
      return false;
    }

    if (code === PAD.LEFT && isPlayScreenOpen() && enterVirtualFocus()) {
      consumedCodes.add(code);
      return true;
    }
    return false;
  };

  onGamepadEvent = handleNavInput;

  // Keyboard arrows / Enter behave like the D-pad / A (only when the game
  // would handle them too, i.e. no text field has focus).
  const KEY_TO_PAD = { 37: PAD.LEFT, 38: PAD.UP, 39: PAD.RIGHT, 40: PAD.DOWN, 13: "confirm", 32: "confirm" };
  const keyboardTargetIsGame = () => !document.activeElement || document.activeElement === document.body;

  const onKey = (kind) => (event) => {
    if (!keyboardTargetIsGame()) return;
    let code = KEY_TO_PAD[event.keyCode];
    if (code === undefined) {
      if (kind === "press" && hasVirtualFocus) exitVirtualFocus();
      return;
    }
    if (code === "confirm") {
      if (!hasVirtualFocus && !consumedCodes.has(swapABButtons ? PAD.B : PAD.A)) return;
      code = swapABButtons ? PAD.B : PAD.A;
    }
    if (kind === "press" && event.repeat && consumedCodes.has(code)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (handleNavInput(kind, code)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
  window.addEventListener("keydown", onKey("press"), true);
  window.addEventListener("keyup", onKey("release"), true);

  // Switching to mouse / touch hands focus back to the game.
  window.addEventListener("mousemove", () => exitVirtualFocus(), true);
  window.addEventListener("touchstart", () => exitVirtualFocus(), true);

  // ----- Mounting -----

  const ensureMounted = () => {
    if (!isPlayScreenOpen()) {
      exitVirtualFocus();
      detach();
      currentRow = null;
      setMode("hidden");
      return;
    }

    const found = findButtonRow();
    if (found) {
      const { row, slotClass } = found;
      if (slot.parentNode !== row) {
        exitVirtualFocus();
        detach();
        slot.className = slotClass; // same flex sizing as the game's buttons
        spacer = makeSpacer(row, slotClass);
        row.insertBefore(spacer, row.firstChild);
        row.insertBefore(slot, spacer);
        mode = "";
      }
      currentRow = row;
      currentSlotClass = slotClass;
      setMode("row");
    } else {
      // Fallback: floating button inside the themed UI root.
      const host = document.querySelector(".menus") || document.getElementById("root") || document.body;
      if (slot.parentNode !== host) {
        exitVirtualFocus();
        detach();
        slot.className = "";
        mode = "";
        host.appendChild(slot);
      }
      currentRow = null;
      currentSlotClass = null;
      setMode("floating");
    }
    keepVirtualFocusValid();
    updateCompactLevel();
  };

  // ----- Mouse / touch -----

  const playPressSound = () => {
    const commands = window.__commands__;
    const command = commands && commands.soundCommandGroup && commands.soundCommandGroup.play;
    if (command && typeof command.callable === "function") {
      command.callable.call(command, "random.click", 1, 1);
    }
  };

  function toggleFilter(fromController) {
    const now = Date.now();
    // mouse + touch + click may all fire for one tap; controller/keys cannot
    if (!fromController && now - lastToggleTime < 250) return;
    lastToggleTime = now;

    playPressSound();
    hideWorlds = !hideWorlds;
    render();
    reemitAll();
  }

  const stop = (event) => {
    if (event) event.stopPropagation();
  };

  const press = (event) => {
    stop(event);
    isPressed = true;
    render();
  };

  const release = (event) => {
    stop(event);
    if (!isPressed) return;
    isPressed = false;
    render();
    toggleFilter();
  };

  const cancelPress = () => {
    if (!isPressed && !isHovered) return;
    isPressed = false;
    isHovered = false;
    render();
  };

  button.addEventListener("mousedown", press);
  button.addEventListener("mouseup", release);
  button.addEventListener("touchstart", press);
  button.addEventListener("touchend", (event) => {
    if (event.cancelable) event.preventDefault(); // avoid emulated mouse events
    release(event);
  });
  button.addEventListener("touchcancel", cancelPress);
  button.addEventListener("click", (event) => {
    stop(event);
    toggleFilter(); // fallback when only "click" is delivered; debounced above
  });
  button.addEventListener("mouseover", () => {
    if (!isHovered) {
      isHovered = true;
      render();
    }
  });
  button.addEventListener("mouseout", (event) => {
    if (event.relatedTarget && button.contains(event.relatedTarget)) return;
    cancelPress();
  });

  // ----- Startup -----

  let mountScheduled = false;
  const scheduleMount = () => {
    if (mountScheduled) return;
    mountScheduled = true;
    window.setTimeout(() => {
      mountScheduled = false;
      ensureMounted();
    }, 16);
  };

  const start = () => {
    render();
    ensureMounted();
    window.setInterval(ensureMounted, 250); // also catches resizes / GUI scale changes
    if (typeof window.MutationObserver === "function") {
      new window.MutationObserver(scheduleMount).observe(document.body || document.documentElement, {
        childList: true,
        subtree: true,
      });
    }
  };

  if (document.body) start();
  else document.addEventListener("DOMContentLoaded", start);
})();
