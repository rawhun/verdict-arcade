(() => {
  "use strict";

  const SAMPLE = "Should we use TypeScript for our next project?";
  const SAMPLE_ID = "sample-typescript";
  const STORE = "verdict-arcade.cases.v1";
  const SOUND_KEY = "verdict-arcade.sound.v1";
  const ROUND_NAMES = ["Opening Statements", "Rebuttals", "The Verdict"];
  const ROUND_LABELS = ["Opening", "Rebuttal", "Verdict"];
  const SIDE_NAMES = { defense: "Defense", opposition: "Opposition" };
  const SAMPLE_PROMPTS = [
    SAMPLE,
    "Should we use SQLite or PostgreSQL for our next project?",
    "Should we use a monolith or microservices for our MVP?",
  ];

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const node = (tag, className, content) => {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (content !== undefined) element.textContent = content;
    return element;
  };
  function button(label, className, onClick) {
    const element = node("button", className, label);
    element.type = "button";
    element.addEventListener("click", onClick);
    return element;
  }
  function field(name, value) {
    for (const item of $$('[data-field="' + name + '"]')) item.textContent = value;
  }
  function pad(number) { return String(number).padStart(3, "0"); }
  function setHidden(element, hidden) {
    if (element) element.hidden = hidden;
  }
  function readLocal(key) {
    try { return localStorage.getItem(key); } catch { return null; }
  }
  function validHearing(value) {
    return value && typeof value.id === "string" && typeof value.prompt === "string" &&
      value.sides && Array.isArray(value.arguments) && value.arguments.length === 4 &&
      value.arguments.every(a => a && a.side in SIDE_NAMES && typeof a.text === "string" && typeof a.title === "string") &&
      Array.isArray(value.interventions) && Array.isArray(value.jurors) && value.jurors.length === 3 &&
      value.jurors.every(j => j && j.vote in SIDE_NAMES && typeof j.reason === "string") &&
      value.verdict && value.verdict.winner in SIDE_NAMES;
  }
  function readLibrary() {
    const empty = { cases: [], selected: null, nextNumber: 2, initialized: false };
    try {
      const source = JSON.parse(readLocal(STORE));
      if (!source || !Array.isArray(source.cases)) return empty;
      const cases = source.cases.filter(item => item && validHearing(item.hearing) &&
        Number.isInteger(item.number) && item.number > 0 && [0, 1, 2].includes(item.round));
      return {
        cases, selected: source.selected, initialized: source.initialized === true,
        nextNumber: Math.max(2, Number.isSafeInteger(source.nextNumber) ? source.nextNumber : 2,
          ...cases.map(item => item.number + 1)),
      };
    } catch { return empty; }
  }

  let library = readLibrary();
  let current = library.cases.find(c => c.hearing.id === library.selected) || library.cases[0];
  let service = { mode: "offline", configured: false };
  // Used only on stateless deployments without a cookie encryption secret.
  // Never include this field in service, the case archive or browser storage.
  let tabSession = null;
  let statusKnown = false;
  let soundOn = readLocal(SOUND_KEY) === "on";
  let audioContext;
  let dialog;
  let dialogVersion = 0;
  let dialogController;
  let panelFocus;
  let announcements;
  let loadingSample = false;
  let sessionOnly = false;

  function announce(message) {
    if (!announcements) return;
    announcements.textContent = "";
    requestAnimationFrame(() => { announcements.textContent = message; });
  }

  function persist() {
    try {
      localStorage.setItem(STORE, JSON.stringify(library));
      sessionOnly = false;
    } catch {
      sessionOnly = true;
      announce("Browser storage is unavailable. Cases will last for this session.");
    }
  }

  async function fetchResponse(path, { method = "GET", body, signal, accept = "application/json" } = {}) {
    if (tabSession && path === "/api/status") {
      method = "POST";
      body = { tabSession };
    } else if (tabSession && method === "POST" && body?.expectedProviderId === tabSession.providerId) {
      body = { ...body, tabSession };
    }
    let response;
    try {
      response = await fetch(path, {
        method, mode: "same-origin", redirect: "error",
        headers: { Accept: accept, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body), signal, cache: "no-store",
      });
    } catch (error) {
      if (error.name === "AbortError") throw error;
      throw new Error("Could not reach the courtroom. Check your connection and try again.");
    }
    return response;
  }

  async function readJSON(response) {
    let data;
    try { data = await response.json(); } catch (error) {
      if (error.name === "AbortError") throw error;
      if (response.status === 504) throw new Error("The courtroom timed out. Please retry or choose a faster model.");
      if (response.status === 404) throw new Error("The courtroom API is missing. Check that the site and its API were deployed together.");
      throw new Error("The courtroom returned an unreadable response (HTTP " + response.status + "). Please retry.");
    }
    if (!response.ok) {
      const detail = data && typeof data === "object" ? data.error : null;
      const message = typeof detail === "string" ? detail
        : typeof detail?.message === "string" ? detail.message : "";
      throw new Error(message || "The courtroom could not complete this request.");
    }
    return data;
  }

  async function request(path, options) {
    const result = await readJSON(await fetchResponse(path, options));
    if (path === "/api/connection" && !options?.signal?.aborted) {
      if (result.sessionMode === "tab" && result.configured) {
        const { providerId, baseUrl, authMode, headerName, protocol, allowCredits, overrides } = result;
        const key = authMode === "ip" ? "" : options.body?.key || tabSession?.key;
        tabSession = { version: 1, providerId, baseUrl, authMode, headerName, protocol,
          allowCredits, assignments: overrides, key };
      } else tabSession = null;
    }
    return result;
  }

  async function readTranscript(response, onEvent) {
    let complete;
    function acceptLine(line) {
      if (!line.trim()) return;
      let event;
      try { event = JSON.parse(line); } catch { throw new Error("A hearing update was unreadable. Please retry."); }
      if (event.type === "error") throw new Error(event.error || "The live hearing stopped before the ruling.");
      if (event.type === "complete") complete = event.hearing;
      else onEvent(event);
    }
    if (response.body?.getReader) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        while (!complete) {
          let packet;
          try { packet = await reader.read(); }
          catch (error) {
            if (error.name === "AbortError") throw error;
            throw new Error("The connection ended during the hearing. Your draft and received statements are shown below.");
          }
          if (packet.done) { buffer += decoder.decode(); acceptLine(buffer); break; }
          buffer += decoder.decode(packet.value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop();
          if (buffer.length > 512 * 1024) throw new Error("The courtroom returned an oversized hearing update.");
          for (const line of lines) acceptLine(line);
        }
      } finally { reader.releaseLock(); }
    } else {
      for (const line of (await response.text()).split("\n")) acceptLine(line);
    }
    if (!complete) throw new Error("The connection closed before a verdict arrived. Your draft is still available.");
    return complete;
  }

  async function getHearing(path, body, signal, onEvent) {
    const stream = body.mode !== "offline" && typeof onEvent === "function";
    const response = await fetchResponse(path, {
      method: "POST", body, signal, accept: stream ? "application/x-ndjson" : "application/json",
    });
    const hearing = stream && response.ok && response.headers.get("Content-Type")?.includes("application/x-ndjson")
      ? await readTranscript(response, onEvent) : await readJSON(response);
    if (!validHearing(hearing)) throw new Error("The hearing was incomplete. Please retry.");
    return hearing;
  }

  function playTone(kind = "select") {
    if (!soundOn) return;
    try {
      const Audio = window.AudioContext || window.webkitAudioContext;
      if (!Audio) return;
      if (!audioContext || audioContext.state === "closed") audioContext = new Audio();
      if (audioContext.state === "suspended") audioContext.resume().catch(() => {});
      const notes = kind === "verdict" ? [330, 415, 494] : kind === "open" ? [392, 523] : [440];
      notes.forEach((frequency, index) => {
        const start = audioContext.currentTime + index * 0.075;
        const oscillator = audioContext.createOscillator();
        const gain = audioContext.createGain();
        oscillator.type = "triangle";
        oscillator.frequency.value = frequency;
        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.exponentialRampToValueAtTime(0.04, start + 0.009);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.11);
        oscillator.connect(gain).connect(audioContext.destination);
        oscillator.start(start);
        oscillator.stop(start + 0.12);
      });
    } catch { /* A browser may disable Web Audio. All actions remain available. */ }
  }

  function renderSound() {
    for (const control of $$('[data-action="sound"]')) {
      control.setAttribute("aria-pressed", String(soundOn));
      control.setAttribute("aria-label", soundOn ? "Mute sound effects" : "Enable sound effects");
      control.title = soundOn ? "Mute sound effects" : "Enable sound effects";
      control.dataset.sound = soundOn ? "on" : "off";
    }
    field("sound", soundOn ? "Sound on" : "Sound off");
  }

  function serviceLabel() {
    if (!statusKnown) return "Connecting…";
    if (service.configured) return service.ready ? providerLabel(service) + " ready" : "Model setup needed";
    return service.hosted === true ? "Demo mode" : "Local demo";
  }

  function renderService() {
    field("engine", serviceLabel());
    for (const element of $$("[data-engine-state]")) element.dataset.engineState = service.configured ? "connected" : "demo";
  }

  async function refreshService() {
    service = await request("/api/status");
    statusKnown = true;
    renderService();
    return service;
  }

  function scrollToHearing() {
    const target = $("#hearing");
    if (!target) return;
    const title = $('[data-field="case-title"]', target);
    if (title) { title.tabIndex = -1; title.focus({ preventScroll: true }); }
    target.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  }

  function renderCredit(container, model) {
    if (!container) return;
    let credit = $(".model-credit", container);
    if (!model || typeof model !== "string") { credit?.remove(); return; }
    if (!credit) { credit = node("small", "model-credit field-hint"); container.append(credit); }
    credit.textContent = "Model · " + model;
  }

  function renderVerdict(host, hearing) {
    const result = hearing.verdict;
    const panel = node("div", "verdict-panel");
    const header = node("header", "verdict-header");
    const tally = hearing.jurors.filter(j => j.vote === result.winner).length;
    header.append(node("span", "verdict-kicker", "Jury decision"),
      node("h3", "verdict-title", result.title),
      node("p", "verdict-summary", tally + " of " + hearing.jurors.length + " jurors support the " + SIDE_NAMES[result.winner].toLowerCase() + "."));
    const grid = node("div", "juror-grid");
    hearing.jurors.forEach((juror, i) => {
      const card = node("article", "juror-card");
      card.dataset.side = juror.vote;
      card.append(node("span", "juror-index", "Juror 0" + (i + 1)),
        node("h4", "juror-name", juror.name), node("p", "juror-focus", juror.focus),
        node("span", "juror-vote", "Votes " + SIDE_NAMES[juror.vote].toLowerCase()),
        node("p", "juror-reason", juror.reason));
      renderCredit(card, juror.model);
      grid.append(card);
    });
    const judge = node("section", "judge-ruling");
    const portrait = node("img", "judge-portrait");
    portrait.src = "/assets/judge.webp";
    portrait.alt = "";
    portrait.width = 80; portrait.height = 80;
    const words = node("div", "judge-words");
    const judgeNext = node("p", "judge-next");
    judgeNext.append(node("strong", "", "Next step. "), document.createTextNode(result.nextStep));
    words.append(node("h4", "judge-label", "Chief Justice Akira’s ruling"), node("p", "judge-text", result.text), judgeNext);
    renderCredit(words, result.model);
    judge.append(portrait, words);
    panel.append(header, grid, judge);
    host.replaceChildren(panel);
  }

  function renderHearing() {
    if (!current) return;
    const { hearing, round, number } = current;
    field("case-number", pad(number));
    field("case-title", hearing.prompt);
    field("round-number", ["01", "02", "03"][round]);
    field("round-title", ROUND_NAMES[round]);
    field("case-status", hearing.mode === "offline" ? "Demo session" : round === 2 ? "Concluded" : "In session");
    field("bench-status", round === 2 ? "Votes recorded" : "Jurors standing by");
    field("case-mode", hearing.mode === "offline" ? "Demo case" : providerLabel(hearing));
    field("input-count", String(hearing.interventions.length));
    field("next-label", round === 0 ? "Next round" : round === 1 ? "Reveal verdict" : "New case");
    field("a-side", hearing.sides.defense);
    field("b-side", hearing.sides.opposition);
    const statements = hearing.arguments.slice(round === 1 ? 2 : 0, round === 1 ? 4 : 2);
    for (const statement of statements) {
      const side = statement.side === "defense" ? "a" : "b";
      field(side + "-title", statement.title);
      field(side + "-text", statement.text);
      field(side + "-model", statement.model || "Demo");
      renderCredit($('[data-field="' + side + '-text"]')?.closest("article"), statement.model);
    }
    for (const element of $$("[data-round]")) {
      const step = Number(element.dataset.round);
      const active = step === round;
      element.classList.toggle("is-active", active);
      element.classList.toggle("active", active);
      element.classList.toggle("is-complete", step < round);
      element.dataset.state = active ? "active" : step < round ? "complete" : "pending";
      if (active) element.setAttribute("aria-current", "step");
      else element.removeAttribute("aria-current");
      if (element.getAttribute("role") === "tab") element.setAttribute("aria-selected", String(active));
    }
    for (const element of $$('[data-panel="arguments"]')) setHidden(element, round === 2);
    for (const element of $$('[data-panel="verdict"]')) {
      if (round === 2) renderVerdict(element, hearing);
      setHidden(element, round !== 2);
    }
    for (const element of $$('[data-action="prev-round"]')) element.disabled = round === 0;
    for (const element of $$('[data-action="next-round"]')) {
      element.disabled = false;
      element.setAttribute("aria-label", ["Advance to rebuttals", "Reveal the jury votes and ruling", "Start a new case"][round]);
    }
    for (const element of $$("[data-current-round]")) element.dataset.currentRound = String(round);
    for (const element of $$("[data-hearing-ready]")) element.dataset.hearingReady = "true";
  }

  function rememberCurrent({ archive = true } = {}) {
    const index = library.cases.findIndex(item => item.hearing.id === current.hearing.id);
    if (index >= 0) library.cases[index] = current;
    else if (archive) library.cases.unshift(current);
    library.selected = current.hearing.id;
    library.initialized = true;
    persist();
  }

  async function loadSample() {
    if (loadingSample || current) return;
    loadingSample = true;
    try {
      const hearing = await getHearing("/api/hearings", { prompt: SAMPLE, id: SAMPLE_ID, mode: "offline" });
      if (current) return;
      current = { hearing, number: 1, round: 0 };
      rememberCurrent({ archive: !library.initialized });
      renderHearing();
    } catch (error) {
      announce(error.message);
      field("case-status", "Server unavailable");
    } finally { loadingSample = false; }
  }

  function setRound(round) {
    if (!current || ![0, 1, 2].includes(round) || round === current.round) return;
    current = { ...current, round };
    rememberCurrent({ archive: library.cases.some(item => item.hearing.id === current.hearing.id) });
    renderHearing();
    playTone(round === 2 ? "verdict" : "select");
    announce("Round " + (round + 1) + ". " + ROUND_NAMES[round] + ".");
  }

  function closeDialog() {
    if (!dialog.open) return;
    dialog.close();
    dialogVersion++;
    dialogController?.abort();
    dialogController = null;
    dialog.replaceChildren();
    if (panelFocus?.isConnected) panelFocus.focus({ preventScroll: true });
  }

  function modal(kicker, title) {
    if (!dialog.open) panelFocus = document.activeElement;
    const version = ++dialogVersion;
    dialogController?.abort();
    dialogController = new AbortController();
    const shell = node("div", "dialog-shell");
    const head = node("div", "dialog-head");
    const titles = node("div", "dialog-titles");
    const heading = node("h2", "dialog-title", title);
    heading.id = "arcade-dialog-title";
    titles.append(node("span", "dialog-kicker", kicker), heading);
    const close = button("×", "dialog-close", closeDialog);
    close.setAttribute("aria-label", "Close dialog");
    head.append(titles, close);
    const body = node("div", "dialog-body");
    shell.append(head, body);
    dialog.replaceChildren(shell);
    dialog.setAttribute("aria-labelledby", heading.id);
    if (!dialog.open) {
      dialog.showModal();
      playTone("open");
    }
    dialog.scrollTop = 0;
    return { body, version, signal: dialogController.signal };
  }

  function focusField(element) {
    requestAnimationFrame(() => {
      if (dialog.open && element.isConnected) element.focus({ preventScroll: true });
    });
  }

  function formMessage() {
    const element = node("p", "dialog-error");
    element.setAttribute("role", "alert");
    element.hidden = true;
    return element;
  }
  function showError(element, error) {
    element.textContent = error.message || String(error);
    element.hidden = false;
  }
  function busyText() {
    const element = node("p", "busy-indicator");
    element.setAttribute("role", "status");
    element.hidden = true;
    return element;
  }

  function transcriptView() {
    const panel = node("section", "stream-panel");
    panel.hidden = true;
    const title = node("h3", "stream-title", "Live proceedings");
    const list = node("div", "stream-list");
    list.setAttribute("role", "log");
    list.setAttribute("aria-label", "Live court transcript");
    list.setAttribute("aria-relevant", "additions");
    list.setAttribute("tabindex", "0");
    panel.append(title, list);
    const stageNames = {
      connecting: "Checking model availability…",
      opening: "The advocates are preparing opening statements…",
      rebuttal: "The advocates are replying to each other…",
      jury: "The three jurors are reviewing the arguments…",
      ruling: "Chief Justice Akira is drafting the ruling…",
    };
    function entry(side, author, heading, text) {
      if (typeof text !== "string") return;
      const row = node("article", "stream-entry");
      row.dataset.side = side;
      row.append(node("span", "stream-meta", author));
      if (heading) row.append(node("h4", "stream-headline", heading));
      row.append(node("p", "stream-text", text));
      const atEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 16;
      list.append(row);
      panel.hidden = false;
      if (atEnd) list.scrollTop = list.scrollHeight;
    }
    return {
      panel,
      reset() { list.replaceChildren(); panel.hidden = true; },
      update(event, busy) {
        if (event.type === "stage" && stageNames[event.stage]) busy.textContent = stageNames[event.stage];
        if (event.type === "argument" && event.argument) {
          const a = event.argument;
          const speaker = a.side === "defense" ? "Nova Vale" : "Rex Cross";
          entry(a.side, speaker + " · " + a.phase, a.title, a.text);
        }
        if (event.type === "ballot" && event.juror) {
          const j = event.juror;
          entry(j.vote, j.name + " · " + j.focus, "Votes " + String(SIDE_NAMES[j.vote] || j.vote).toLowerCase(), j.reason);
        }
      },
    };
  }

  function setBusy(form, status, message) {
    form.setAttribute("aria-busy", String(Boolean(message)));
    for (const control of Array.from(form.elements)) {
      if (message) {
        if (!control.hasAttribute("data-before-busy")) control.dataset.beforeBusy = String(control.disabled);
        control.disabled = true;
      } else if (control.hasAttribute("data-before-busy")) {
        control.disabled = control.dataset.beforeBusy === "true";
        delete control.dataset.beforeBusy;
      }
    }
    status.textContent = message;
    status.hidden = !message;
  }

  function formField(form, { label, id, multiline = false, max, hint, value = "", type = "text" }) {
    const wrapper = node("div", "form-field");
    const caption = node("label", "field-label", label);
    caption.htmlFor = id;
    const control = node(multiline ? "textarea" : "input", multiline ? "dialog-textarea" : "dialog-input");
    control.id = id;
    if (!multiline) control.type = type;
    else control.rows = 4;
    control.value = value;
    if (max) control.maxLength = max;
    wrapper.append(caption, control);
    if (hint) {
      const explanation = node("p", "field-hint", hint);
      explanation.id = id + "-hint";
      control.setAttribute("aria-describedby", explanation.id);
      wrapper.append(explanation);
    }
    form.append(wrapper);
    return control;
  }

  function submitButton(label) {
    const element = node("button", "button-primary", label);
    element.type = "submit";
    return element;
  }

  function providerLabel(record) {
    if (!record || record.mode === "offline") return "Demo";
    if (typeof record.provider?.name === "string") return record.provider.name;
    if (typeof record.providerName === "string") return record.providerName;
    if (record.mode === "agentrouter") return "AgentRouter";
    return "Model provider";
  }

  let caseDraft = "";

  function wizardSteps(body, active) {
    const list = node("ol", "wizard-steps");
    list.setAttribute("aria-label", "Case setup progress");
    ["Connect", "Hear case"].forEach((label, index) => {
      const step = index + 1;
      const item = node("li", "wizard-step");
      if (step === active) item.setAttribute("aria-current", "step");
      if (step < active) item.classList.add("is-complete");
      item.append(node("b", "", "0" + step), node("span", "", label));
      list.append(item);
    });
    body.append(list);
  }

  function showNewCase() { openSetup({ kind: "case", draft: caseDraft }); }

  function samePanel(first, second) {
    if (!first || !second || !second.configured || second.providerId !== first.providerId ||
      first.allowCredits !== second.allowCredits || first.mode !== second.mode) return false;
    return Object.keys(ASSIGNMENT_LABELS).every(role => first.assignments?.[role] === second.assignments?.[role]);
  }

  function sameChoices(first, second) {
    return Object.keys(ASSIGNMENT_LABELS).every(role => (first?.[role] || "") === (second?.[role] || ""));
  }

  function guard(id) { return id ? { expectedProviderId: id } : {}; }

  function showCourt(flow, notice = "", demo = false, startImmediately = false) {
    if (!demo && !service.configured) { showConnection(flow, notice); return; }
    const filing = flow.kind === "case";
    let state = service;
    const title = demo ? "File a demo case" : filing ? "Bring your case" : "Your court models";
    const view = setupForm(flow, demo ? 0 : 2, title, notice);
    const { form, error, busy, version, signal } = view;
    let prompt;
    const rememberDraft = () => { if (prompt) caseDraft = flow.draft = prompt.value; };
    if (filing) {
      prompt = formField(form, { label: "Question before the court", id: "new-case-prompt", multiline: true, max: 2000, value: flow.draft || "" });
      prompt.placeholder = "What decision should the court debate?";
      prompt.required = true; prompt.minLength = 3;
      prompt.addEventListener("input", rememberDraft);
      const examples = node("details", "sample-examples record-details");
      const samples = node("div", "sample-list");
      for (const example of SAMPLE_PROMPTS) samples.append(button(example, "sample-button", () => {
        prompt.value = example; rememberDraft(); prompt.focus();
      }));
      examples.append(node("summary", "field-label", "Try a case prompt"), samples);
      form.append(examples);
    }
    const redraw = message => { rememberDraft(); showCourt(flow, message); };
    const roster = demo ? null : courtModels(view, state, redraw, !filing);
    if (filing) form.append(node("p", "field-hint", demo ? "The courtroom server uses prepared arguments for this demo. No model provider receives your question."
      : providerLabel(state) + " will receive your question and any evidence you submit."));
    const transcript = transcriptView();
    const actions = node("div", "dialog-actions");
    actions.append(button(demo ? "Back" : "Connection settings", "button-secondary", () => { rememberDraft(); showConnection(flow); }));
    const submit = submitButton(demo ? "Open demo hearing" : filing ? "Start hearing" : "Save model settings");
    submit.disabled = !demo && !state.ready;
    actions.append(submit);
    form.append(error, busy, transcript.panel, actions);
    if (!demo) {
      const subactions = node("div", "dialog-subactions");
      subactions.append(button("Refresh models", "text-button", () => {
        rememberDraft();
        updateConnection(view, { body: { ...guard(state.providerId), allowCredits: state.allowCredits, assignments: roster.choices() },
          progress: "Refreshing the provider’s model catalog…" }, () => redraw("Model catalog refreshed."));
      }));
      if (!filing && state.source === "session") subactions.append(button("Disconnect provider", "text-button", () => {
        updateConnection(view, { method: "DELETE", progress: "Disconnecting the provider…" }, () => showConnection(flow, "Provider disconnected."));
      }));
      form.append(subactions);
    }
    if (prompt) focusField(prompt);
    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (submit.disabled || form.getAttribute("aria-busy") === "true") return;
      rememberDraft();
      const question = filing ? flow.draft.trim() : "";
      if (filing && question.length < 3) { showError(error, "Enter a question of at least 3 characters."); prompt.focus(); return; }
      error.hidden = true; transcript.reset();
      setBusy(form, busy, demo ? "Preparing the demo hearing…" : "Checking your court panel…");
      try {
        const payload = { prompt: question, mode: demo ? "offline" : state.mode };
        if (!demo) {
          let latest = await request("/api/status", { signal });
          if (version !== dialogVersion) return;
          applyService(latest);
          if (!samePanel(state, latest)) {
            if (latest.configured && latest.discovered !== false) redraw("The connection or panel changed. Review the current recommendations.");
            else showConnection(flow, "The connection changed. Reconnect to continue.");
            return;
          }
          const choices = roster.choices();
          if (!sameChoices(choices, state.overrides || state.preferences)) {
            latest = await request("/api/connection", { method: "POST", body: {
              assignments: choices, allowCredits: state.allowCredits, ...guard(state.providerId),
            }, signal });
            if (version !== dialogVersion) return;
            applyService(latest);
          }
          if (!latest.ready || latest.providerId !== state.providerId) { redraw("The available panel changed. Review the current recommendations."); return; }
          if (!filing) { redraw("Model assignments saved."); return; }
          for (const [role, chosen] of Object.entries(choices)) {
            if (latest.assignments?.[role] !== chosen) { redraw("A selected model changed. Review the current panel."); return; }
          }
          // A retry after a provider failure must recognize this form's own saved choices.
          state = latest;
          Object.assign(payload, guard(latest.providerId), { expectedAssignments: { ...latest.assignments }, expectedAllowCredits: latest.allowCredits });
        }
        const hearing = await getHearing("/api/hearings", payload, signal,
          entry => { if (version === dialogVersion) transcript.update(entry, busy); });
        if (version !== dialogVersion) return;
        current = { hearing, number: library.nextNumber++, round: 0 };
        caseDraft = "";
        rememberCurrent(); renderHearing(); closeDialog(); scrollToHearing(); playTone("open");
        announce("Case " + pad(current.number) + " opened. " + hearing.prompt);
      } catch (problem) {
        if (version === dialogVersion && problem.name !== "AbortError") showError(error, problem);
      } finally { if (version === dialogVersion) setBusy(form, busy, ""); }
    });
    if (startImmediately && filing && !submit.disabled) form.requestSubmit(submit);
  }

  function showInput() {
    if (!current) { showNewCase(); return; }
    const original = current;
    const { hearing } = original;
    const { body, version, signal } = modal("Case " + pad(original.number), "Enter evidence");
    body.append(node("p", "dialog-case-title", hearing.prompt));
    if (hearing.interventions.length) {
      const list = node("ol", "record-list");
      for (const text of hearing.interventions) list.append(node("li", "record-item", text));
      const details = node("details", "record-details");
      details.append(node("summary", "field-label", "On the record (" + hearing.interventions.length + ")"), list);
      body.append(details);
    }
    if (hearing.interventions.length >= 20) {
      body.append(node("p", "field-hint", "This case has reached its limit of 20 evidence submissions."));
      return;
    }
    const form = node("form", "dialog-form");
    const input = formField(form, {
      label: "Your input", id: "case-input", multiline: true, max: 800,
      hint: "Add a constraint, fact, or objection for the advocates and jury to consider.",
    });
    const connectedAtEntry = service.providerId;
    if (hearing.mode === "offline") {
      form.append(node("p", "field-hint", "The courtroom server processes your demo evidence without contacting a model provider."));
    } else {
      const destination = hearing.provider?.baseUrl || (service.mode === hearing.mode && (service.baseUrl || service.gateway));
      if (destination) form.append(node("p", "field-hint", "Submitting sends this case and its evidence to " + destination + "."));
    }
    input.placeholder = "For example, our team already knows the existing stack and has two weeks to ship.";
    input.required = true;
    const error = formMessage();
    const busy = busyText();
    const transcript = transcriptView();
    const actions = node("div", "dialog-actions");
    actions.append(button("Cancel", "button-secondary", closeDialog), submitButton("Submit evidence"));
    form.append(error, busy, transcript.panel, actions);
    body.append(form);
    focusField(input);
    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (form.getAttribute("aria-busy") === "true") return;
      const submission = input.value.trim();
      if (!submission) { showError(error, "Enter your evidence first."); input.focus(); return; }
      error.hidden = true;
      transcript.reset();
      setBusy(form, busy, "Reconsidering the hearing with your evidence…");
      try {
        const payload = {
          id: hearing.id, prompt: hearing.prompt, createdAt: hearing.createdAt,
          mode: hearing.mode, interventions: [...hearing.interventions, submission],
        };
        if (hearing.mode !== "offline") {
          const live = await request("/api/status", { signal });
          if (version !== dialogVersion) return;
          applyService(live);
          if (!live.ready || live.mode !== hearing.mode || (hearing.provider?.baseUrl && live.baseUrl !== hearing.provider.baseUrl)) {
            throw new Error("Reconnect the original " + providerLabel(hearing) + " endpoint in Model settings before submitting evidence.");
          }
          if (!hearing.provider?.baseUrl && live.providerId !== connectedAtEntry) {
            throw new Error("The provider connection changed. Reopen the evidence form to review its destination.");
          }
          Object.assign(payload, guard(live.providerId));
          if (hearing.provider?.baseUrl) payload.expectedBaseUrl = hearing.provider.baseUrl;
        }
        const updated = await getHearing("/api/hearings/" + encodeURIComponent(hearing.id) + "/interventions", payload, signal,
          event => { if (version === dialogVersion) transcript.update(event, busy); });
        if (version !== dialogVersion) return;
        current = { ...original, hearing: updated, round: 1 };
        rememberCurrent(); renderHearing(); closeDialog(); scrollToHearing(); playTone();
        announce("Evidence entered. Updated rebuttals are ready. Reveal the verdict to see the jury’s decision.");
      } catch (problem) {
        if (version === dialogVersion && problem.name !== "AbortError") showError(error, problem);
      } finally { if (version === dialogVersion) setBusy(form, busy, ""); }
    });
  }

  function showArchive() {
    const { body } = modal("Court records", "Case archive");
    body.append(node("p", "field-hint", sessionOnly
      ? "Browser storage is unavailable. These cases will last for this session."
      : "Cases are saved in this browser. Select a case to return to its hearing."));
    const list = node("div", "archive-list");
    const sorted = [...library.cases].sort((a, b) => b.number - a.number);
    if (!sorted.length) list.append(node("p", "archive-empty", "The archive is empty."));
    for (const record of sorted) {
      const row = node("div", "archive-item");
      const open = button("", "archive-open", () => {
        current = record;
        rememberCurrent(); renderHearing(); closeDialog(); scrollToHearing();
        announce("Opened case " + pad(record.number) + ".");
      });
      const date = new Date(record.hearing.createdAt);
      const parts = ["Case " + pad(record.number), providerLabel(record.hearing), ROUND_LABELS[record.round]];
      if (!Number.isNaN(date.getTime())) parts.push(date.toLocaleDateString(undefined, { month: "short", day: "numeric" }));
      open.append(node("span", "archive-meta", parts.join(" · ")), node("span", "archive-title", record.hearing.prompt));
      const remove = button("Remove", "archive-delete", () => showDelete(record));
      remove.setAttribute("aria-label", "Remove case " + pad(record.number));
      row.append(open, remove);
      list.append(row);
    }
    body.append(list);
    const actions = node("div", "dialog-actions");
    actions.append(button("New case", "button-primary", () => showNewCase()));
    body.append(actions);
  }

  function showDelete(record) {
    const { body } = modal("Court records", "Remove case " + pad(record.number) + "?");
    body.append(node("p", "dialog-case-title", record.hearing.prompt),
      node("p", "field-hint", "This removes the hearing and its evidence from this browser."));
    const actions = node("div", "dialog-actions");
    const back = button("Keep case", "button-secondary", showArchive);
    actions.append(back, button("Remove case", "button-primary button-danger", () => {
      library.cases = library.cases.filter(c => c.hearing.id !== record.hearing.id);
      if (current?.hearing.id === record.hearing.id) {
        current = library.cases[0];
        library.selected = current?.hearing.id || null;
      }
      persist();
      if (current) renderHearing(); else loadSample();
      showArchive(); announce("Case removed from the archive.");
    }));
    body.append(actions);
    focusField(back);
  }

  function showHelp() {
    const { body } = modal("Player guide", "How to play");
    const list = node("ol", "guide-list");
    const steps = [
      ["File your case", "Ask a decision question. The advocates will take opposing positions."],
      ["Hear both sides", "Read Nova Vale’s opening and Rex Cross’s response. Advance to hear their rebuttals."],
      ["Enter evidence", "Use Your input to add a fact or constraint. The court will reconsider its arguments and votes."],
      ["Reveal the verdict", "Read three individual votes and Chief Justice Akira’s ruling. Reopen any saved case from the archive."],
    ];
    steps.forEach(([title, desc], i) => {
      const item = node("li", "guide-item");
      const text = node("div");
      text.append(node("h3", "", title), node("p", "", desc));
      item.append(node("span", "guide-number", "0" + (i + 1)), text);
      list.append(item);
    });
    body.append(list);
    const actions = node("div", "dialog-actions");
    actions.append(button("Back to court", "button-primary", closeDialog));
    body.append(actions);
  }

  const ASSIGNMENT_LABELS = {
    defense: "Nova Vale · Defense",
    opposition: "Rex Cross · Opposition",
    evidence: "Sora · Evidence",
    feasibility: "Kai · Feasibility",
    impact: "Mika · Impact",
    chief: "Akira · Chief justice",
  };

  function applyService(next) {
    service = next;
    statusKnown = true;
    renderService();
  }

  function loadSettings() {
    openSetup({ kind: "settings" });
  }

  async function openSetup(flow) {
    const filing = flow.kind === "case";
    const { body, signal, version } = modal(filing ? "Court clerk" : "Court controls", filing ? "Start a case" : "Model settings");
    const status = busyText();
    status.hidden = false;
    status.textContent = "Checking your connection…";
    body.append(status);
    try {
      const next = await request("/api/status", { signal });
      if (version !== dialogVersion) return;
      applyService(next);
      if (next.configured && next.discovered !== false) showCourt(flow);
      else showConnection(flow);
    } catch (problem) {
      if (version !== dialogVersion || problem.name === "AbortError") return;
      status.hidden = true;
      const error = formMessage();
      showError(error, problem);
      const recovery = node("form", "dialog-form");
      recovery.append(error, button("Retry connection", "button-secondary", () => openSetup(flow)));
      if (service.source === "session" || !statusKnown) {
        recovery.append(button("Disconnect provider", "text-button", () => {
          updateConnection({ form: recovery, error, busy: status, version, signal },
            { method: "DELETE", progress: "Disconnecting the provider…" },
            () => showConnection(flow, "Provider disconnected."));
        }));
      }
      body.append(recovery);
    }
  }

  function setupForm(flow, step, title, notice = "") {
    const filing = flow.kind === "case";
    const header = filing ? step ? "New case · Step " + step + " of 2" : "Demo" : "Model settings";
    const { body, signal, version } = modal(header, title);
    if (filing && step) wizardSteps(body, step);
    const form = node("form", "dialog-form");
    const error = formMessage();
    const busy = busyText();
    if (notice) {
      const note = node("p", "settings-notice", notice);
      note.setAttribute("role", "status");
      form.append(note);
    }
    body.append(form);
    return { form, error, busy, signal, version };
  }

  async function updateConnection(view, options, onSuccess, onError) {
    const { form, error, busy, version, signal } = view;
    if (form.getAttribute("aria-busy") === "true") return;
    error.hidden = true;
    setBusy(form, busy, options.progress);
    try {
      const next = await request("/api/connection", { method: options.method || "POST", body: options.body, signal });
      if (version !== dialogVersion) return;
      applyService(next);
      onSuccess(next);
    } catch (problem) {
      if (version !== dialogVersion || problem.name === "AbortError") return;
      showError(error, problem);
      if (onError) onError();
    } finally { if (version === dialogVersion) setBusy(form, busy, ""); }
  }

  function selectField(form, label, id, choices, value) {
    const field = node("div", "form-field");
    const caption = node("label", "field-label", label);
    const select = node("select", "dialog-input"); select.id = id; caption.htmlFor = id;
    for (const [code, name] of choices) {
      const option = node("option", "", name); option.value = code; select.append(option);
    }
    select.value = value;
    field.append(caption, select); form.append(field);
    return select;
  }

  function canonicalBase(raw) {
    try {
      const url = new URL(raw);
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return "";
      return url.origin + (url.pathname.replace(/\/+$/, "") || "/v1");
    } catch { return ""; }
  }

  function providerGuide(guide, base, auth) {
    guide.replaceChildren(node("summary", "field-label", auth === "ip" ? "Configure your IP allowlist" : "Where to get a key"));
    if (auth === "ip") {
      const instructions = service.hosted === true
        ? "Ask the site owner for this Vercel deployment’s static outbound IP addresses. Your device’s IP does not apply."
        : "Add this server’s outbound IP to the provider’s allowlist.";
      guide.append(node("p", "field-hint", instructions + " If the endpoint also requires a key, keep the IP allowlisted and choose a key-based option."));
      return;
    }
    let host = "";
    try { host = new URL(base).hostname; } catch { /* The user may still be typing the endpoint. */ }
    const portals = {
      "agentrouter.org": ["AgentRouter API tokens", "https://agentrouter.org/console/token", "Sign in to AgentRouter, create or select a token, then copy its key."],
      "co.agentrouter.org": ["Request an enterprise key", "https://co.agentrouter.org/portal/contact", "Request enterprise access or ask your organization’s administrator for an organization-issued key."],
      "api.openai.com": ["OpenAI API keys", "https://platform.openai.com/api-keys", "Create a project API key in your OpenAI dashboard and copy it here."],
      "openrouter.ai": ["OpenRouter API keys", "https://openrouter.ai/settings/keys", "Create a key in your OpenRouter account settings and copy it here."],
      "api.groq.com": ["Groq API keys", "https://console.groq.com/keys", "Create a key in the Groq console and copy it here."],
    };
    const portal = portals[host];
    guide.append(node("p", "field-hint", portal ? portal[2] : "Open your provider’s dashboard and find API keys or credentials. Create or select a key with model-listing and text-generation access."));
    if (portal) {
      const link = node("a", "provider-link", portal[0] + " ↗");
      link.href = portal[1]; link.target = "_blank"; link.rel = "noopener noreferrer"; guide.append(link);
    }
  }

  function showConnection(flow, notice = "") {
    const view = setupForm(flow, 1, "Connect a provider", notice);
    const { form, error, busy } = view;
    const hosted = service.hosted === true;
    const initialBase = service.configured ? (service.baseUrl || service.gateway || "") : "";
    const initialAuth = service.authMode || "bearer";
    const initialHeader = service.headerName || "x-api-key";
    const base = formField(form, { label: "API base URL", id: "provider-base-url", type: "url", value: initialBase,
      hint: hosted ? "Use a public HTTPS API prefix such as https://api.example.com/v1. Local servers are unavailable here."
        : "Use the API prefix that serves the provider’s model catalog and text-generation endpoints." });
    base.placeholder = "https://api.example.com/v1"; base.required = true; base.spellcheck = false; base.autocomplete = "off";
    const presets = node("div", "provider-preset-line");
    presets.append(node("span", "", "Quick setup"));
    const auth = selectField(form, "Authentication", "provider-auth-mode", [
      ["bearer", "Bearer token"], ["static", "Static API key header"], ["ip", "IP allowlist / no key header"],
    ], initialAuth);
    form.insertBefore(presets, auth.closest(".form-field"));
    const header = formField(form, { label: "Key header name", id: "provider-header-name", max: 128, value: initialHeader });
    header.spellcheck = false; header.autocomplete = "off";
    const key = formField(form, { label: "API key", id: "provider-api-key", type: "password",
      hint: !hosted ? "Your local server keeps the key in memory for this session."
        : service.sessionMode === "tab" ? "This tab keeps the key in memory and sends it through the courtroom server to your provider. Reloading clears it."
          : "The courtroom server sends the key to your provider and stores it in an encrypted browser cookie for up to 12 hours." });
    key.autocomplete = "off"; key.spellcheck = false;
    const guide = node("details", "key-guide"); form.append(guide);
    const advanced = node("details", "provider-advanced record-details");
    advanced.append(node("summary", "field-label", "Connection options"));
    const protocol = selectField(advanced, "Text API protocol", "provider-protocol", [
      ["auto", "Detect automatically"], ["chat", "Chat completions"], ["responses", "Responses API"], ["messages", "Messages API"],
    ], service.protocol || "auto");
    form.append(advanced);
    const authHint = node("p", "field-hint"); auth.closest(".form-field").append(authHint);
    let oldIdentity = "";
    function fieldsChanged() {
      const staticKey = auth.value === "static";
      const needsKey = auth.value !== "ip";
      const address = canonicalBase(base.value.trim());
      const identity = address + "|" + auth.value + "|" + (staticKey ? header.value.trim().toLowerCase() : "");
      if (oldIdentity && oldIdentity !== identity) key.value = "";
      oldIdentity = identity;
      const canReuse = service.configured && address === canonicalBase(initialBase) && auth.value === initialAuth &&
        (!staticKey || header.value.trim().toLowerCase() === initialHeader.toLowerCase());
      header.closest(".form-field").hidden = !staticKey; header.disabled = !staticKey; header.required = staticKey;
      key.closest(".form-field").hidden = !needsKey; key.disabled = !needsKey; key.required = needsKey && !canReuse;
      key.placeholder = canReuse ? "Leave blank to use the connected key" : "Paste your provider key";
      authHint.textContent = auth.value === "ip"
        ? hosted ? "Your provider must allow this Vercel deployment’s outbound IP addresses. No credential header is sent."
          : "The provider must already allow this server’s outbound IP. No credential header is sent."
        : auth.value === "static" ? "Sends the key in the named header. Provider-side IP allowlists may also apply."
          : "Sends the token in the Authorization header. Provider-side IP allowlists may also apply.";
      providerGuide(guide, base.value, auth.value);
      return canReuse;
    }
    for (const [label, url] of [["AgentRouter", "https://agentrouter.org/v1"], ["Enterprise", "https://co.agentrouter.org/v1"]]) {
      presets.append(button(label, "sample-button provider-preset", () => {
        base.value = url; auth.value = "bearer"; protocol.value = "auto"; fieldsChanged(); guide.open = true; key.focus();
      }));
    }
    fieldsChanged();
    base.addEventListener("input", fieldsChanged); auth.addEventListener("change", fieldsChanged); header.addEventListener("input", fieldsChanged);
    let question;
    const submit = submitButton("Find models");
    function rememberPrompt() {
      if (!question) return;
      caseDraft = flow.draft = question.value;
      submit.textContent = question.value.trim() ? "Find models & start hearing" : "Find models";
    }
    if (flow.kind === "case") {
      question = formField(form, { label: "Case question (optional)", id: "connect-case-prompt", multiline: true, max: 2000,
        value: flow.draft || "", hint: "Include a question to start immediately with verified free models. Other prices require your approval." });
      question.rows = 2; question.placeholder = "What decision should the court debate?";
      question.addEventListener("input", rememberPrompt); rememberPrompt();
    }
    const actions = node("div", "dialog-actions");
    actions.append(button("Cancel", "button-secondary", closeDialog), submit); form.append(error, busy, actions);
    if (flow.kind === "case") form.append(button("File a demo case instead", "wizard-demo text-button", () => {
      rememberPrompt(); showCourt(flow, "", true);
    }));
    if (service.source === "session") form.append(button("Disconnect provider", "text-button", () => {
      rememberPrompt();
      updateConnection(view, { method: "DELETE", progress: "Disconnecting the provider…" }, () => showConnection(flow, "Provider disconnected."));
    }));
    form.addEventListener("submit", event => {
      event.preventDefault();
      if (form.getAttribute("aria-busy") === "true") return;
      rememberPrompt();
      const canReuse = fieldsChanged();
      const address = canonicalBase(base.value.trim());
      if (!address || (hosted && !address.startsWith("https://"))) {
        showError(error, hosted ? "Enter a public HTTPS API base URL without credentials, a query or a fragment."
          : "Enter a complete HTTP or HTTPS API base URL without embedded credentials, a query or a fragment.");
        base.focus(); return;
      }
      const config = { baseUrl: base.value.trim(), authMode: auth.value, protocol: protocol.value };
      if (auth.value === "static") {
        const name = header.value.trim();
        if (!name) { showError(error, "Enter the header name supplied by your provider."); header.focus(); return; }
        config.headerName = name;
      }
      if (auth.value !== "ip") {
        if (key.value.trim()) config.key = key.value.trim();
        else if (!canReuse) { showError(error, "Enter a key for this endpoint and authentication method."); key.focus(); return; }
      }
      const startIfFree = Boolean(question && flow.draft.trim());
      if (startIfFree && flow.draft.trim().length < 3) { showError(error, "Enter a question of at least 3 characters."); question.focus(); return; }
      if (!canReuse || config.key) { config.allowCredits = false; config.assignments = {}; }
      else Object.assign(config, guard(service.providerId));
      key.value = "";
      updateConnection(view, { body: config, progress: "Finding compatible models and seating the court…" }, next => {
        if (!next.configured || next.discovered === false) { showConnection(flow, "The provider could not verify this connection."); return; }
        const freeModels = new Set((next.models || []).filter(m => m.free).map(m => m.id));
        const freeCourt = next.ready && !next.allowCredits && Object.keys(ASSIGNMENT_LABELS).every(role => freeModels.has(next.assignments?.[role]));
        showCourt(flow, "", false, startIfFree && freeCourt);
      });
    });
    focusField(base);
  }

  function courtModels(view, state, redraw, expanded) {
    const { form } = view;
    const catalog = Array.isArray(state.models) ? state.models.filter(m => m && typeof m.id === "string") : [];
    const eligible = catalog.filter(m => m.free || state.allowCredits);
    const short = new Set(state.shortlist || Object.values(state.assignments || {}));
    const previous = state.overrides || state.preferences || {};
    const selects = {};
    const summary = node("section", "court-summary");
    const head = node("div", "court-summary-head");
    head.append(node("h3", "field-label", "Recommended court"), node("span", "field-hint", providerLabel(state)));
    const shortlist = node("ul", "model-shortlist");
    const pricing = node("p", "model-pricing field-hint");
    const count = state.pricingCounts || {
      zero: catalog.filter(m => m.free).length, priced: catalog.filter(m => m.freeStatus === "priced").length,
      unknown: catalog.filter(m => !m.free && m.freeStatus !== "priced").length,
    };
    const settings = node("details", "model-options record-details");
    settings.open = expanded;
    settings.append(node("summary", "field-label", "Adjust court models"));
    const assignments = node("div", "assignment-list");
    function choices() {
      const chosen = {};
      for (const [role, select] of Object.entries(selects)) if (select.value) chosen[role] = select.value;
      return chosen;
    }
    function updateSummary() {
      const seats = new Map();
      for (const [role, label] of Object.entries(ASSIGNMENT_LABELS)) {
        const id = selects[role]?.value || (previous[role] && selects[role] ? "Suggested on start" : state.assignments?.[role]);
        if (!id) continue;
        if (!seats.has(id)) seats.set(id, []);
        seats.get(id).push(label.split(" · ")[0]);
      }
      shortlist.replaceChildren();
      for (const [id, cast] of seats) {
        const item = node("li", "model-shortlist-item");
        item.append(node("strong", "", id), node("span", "", cast.length === 6 ? "All six seats" : cast.join(", ")));
        shortlist.append(item);
      }
    }
    if (eligible.length) {
      for (const [role, label] of Object.entries(ASSIGNMENT_LABELS)) {
        const item = node("div", "assignment-item");
        const caption = node("label", "field-label", label);
        const select = node("select", "dialog-input");
        select.id = "assignment-" + role; caption.htmlFor = select.id;
        const suggested = state.assignments?.[role];
        const auto = node("option", "", suggested && !previous[role] ? "Suggested · " + suggested : "Use suggested model");
        auto.value = ""; select.append(auto);
        const recommended = node("optgroup"); recommended.label = "Shortlist";
        const others = node("optgroup"); others.label = "Other compatible models";
        for (const model of eligible) {
          const cost = model.free ? "free" : model.freeStatus === "priced" ? "provider pricing" : "price unverified";
          const option = node("option", "", model.id + " · " + cost); option.value = model.id;
          (short.has(model.id) ? recommended : others).append(option);
        }
        if (recommended.children.length) select.append(recommended);
        if (others.children.length) select.append(others);
        if (eligible.some(m => m.id === previous[role])) select.value = previous[role];
        select.addEventListener("change", updateSummary);
        selects[role] = select;
        item.append(caption, select); assignments.append(item);
      }
      settings.append(assignments);
    }
    if (!catalog.length) pricing.textContent = "The provider returned no compatible text models. Check the endpoint and account access, then refresh models.";
    else if (!eligible.length) pricing.textContent = "No models have a verified zero price. This catalog contains " + count.priced + " priced and " + count.unknown + " unverified-price models.";
    else pricing.textContent = state.allowCredits ? "Provider pricing applies. Some routes may have unverified rates." : "Only routes with verified zero pricing are eligible.";
    summary.append(head, shortlist, pricing);
    if (count.priced || count.unknown || state.allowCredits) {
      const creditsLine = node("label", "settings-check");
      const credits = node("input"); credits.type = "checkbox"; credits.checked = state.allowCredits === true;
      creditsLine.append(credits, document.createTextNode("Allow models that may incur charges"));
      credits.addEventListener("change", () => {
        const allow = credits.checked;
        const manual = choices();
        for (const [role, id] of Object.entries(manual)) {
          if (!allow && !catalog.some(m => m.id === id && m.free)) delete manual[role];
        }
        updateConnection(view, {
          body: { ...guard(state.providerId), allowCredits: allow, assignments: manual }, progress: "Updating the recommended court…",
        }, () => redraw(""), () => { credits.checked = state.allowCredits === true; });
      });
      summary.append(creditsLine);
    }
    if (eligible.length) summary.append(settings);
    updateSummary(); form.append(summary);
    return { choices };
  }

  function showJurors() {
    if (!current) return;
    const { hearing, number, round } = current;
    const { body } = modal("Case " + pad(number), "The jury bench");
    body.append(node("p", "field-hint", round < 2 ? "The jury votes after counsel’s rebuttals. Each juror weighs a different part of the case." : "The jury has voted. Each juror’s reasoning is on the record."));
    const list = node("div", "juror-grid");
    const roles = {
      evidence: "Weighs how well the claims are supported.",
      feasibility: "Considers time, resources, and implementation.",
      impact: "Considers who benefits and what could go wrong.",
    };
    hearing.jurors.forEach((j, index) => {
      const card = node("article", "juror-card");
      card.append(node("span", "juror-index", "Juror 0" + (index + 1)), node("h3", "juror-name", j.name),
        node("span", "juror-focus", j.focus));
      if (round === 2) {
        card.dataset.side = j.vote;
        card.append(node("p", "juror-vote", "Votes " + SIDE_NAMES[j.vote].toLowerCase()), node("p", "juror-reason", j.reason));
      } else card.append(node("p", "juror-reason", roles[String(j.focus).toLowerCase()] || "Will cast an independent vote after the rebuttals."));
      renderCredit(card, j.model);
      list.append(card);
    });
    body.append(list);
    const actions = node("div", "dialog-actions");
    actions.append(button("Return to hearing", "button-primary", closeDialog));
    body.append(actions);
  }

  async function watchDemo() {
    const previous = current;
    const existing = library.cases.find(c => c.hearing.id === SAMPLE_ID);
    const replay = library.cases.find(c => (c.hearing.id === SAMPLE_ID || c.hearing.id.startsWith("demo-")) &&
      c.hearing.prompt === SAMPLE && !c.hearing.interventions.length);
    if (replay) {
      current = { ...replay, round: 0 }; rememberCurrent(); renderHearing(); scrollToHearing(); playTone("open");
      announce("Demo hearing opened."); return;
    }
    try {
      // Replaying the example preserves the case record if a user has submitted evidence.
      const id = existing ? "demo-" + crypto.randomUUID() : SAMPLE_ID;
      const hearing = await getHearing("/api/hearings", { prompt: SAMPLE, id, mode: "offline" });
      if (current !== previous) return;
      current = { hearing, number: existing ? library.nextNumber++ : 1, round: 0 };
      rememberCurrent(); renderHearing(); scrollToHearing(); playTone("open"); announce("Demo hearing opened.");
    } catch (error) { showServiceError(error); }
  }

  function showServiceError(error) {
    const { body } = modal("Court connection", "The server is unavailable");
    const message = formMessage();
    showError(message, error);
    body.append(message, button("Return to court", "button-secondary", closeDialog));
  }

  function dispatch(action) {
    switch (action) {
      case "courtroom":
        closeDialog();
        window.scrollTo({ top: 0, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
        break;
      case "new-case": showNewCase(); break;
      case "demo": watchDemo(); break;
      case "archive": showArchive(); break;
      case "help": showHelp(); break;
      case "jurors": showJurors(); break;
      case "input": showInput(); break;
      case "settings": loadSettings(); break;
      case "prev-round": if (current) setRound(current.round - 1); break;
      case "next-round":
        if (!current) { showNewCase(); break; }
        if (current.round === 2) showNewCase(); else setRound(current.round + 1);
        break;
      case "restart": setRound(0); break;
      case "sound":
        soundOn = !soundOn;
        try { localStorage.setItem(SOUND_KEY, soundOn ? "on" : "off"); } catch { /* Session preference still applies. */ }
        renderSound(); playTone(); announce(soundOn ? "Sound effects enabled." : "Sound effects muted.");
        break;
    }
  }

  function start() {
    dialog = $("#arcade-dialog");
    if (!dialog) { dialog = node("dialog"); dialog.id = "arcade-dialog"; document.body.append(dialog); }
    dialog.classList.add("arcade-dialog");
    dialog.addEventListener("cancel", event => { event.preventDefault(); closeDialog(); });
    dialog.addEventListener("click", event => {
      if (event.target !== dialog) return;
      const bounds = dialog.getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) closeDialog();
    });
    announcements = node("div", "sr-only");
    announcements.setAttribute("role", "status");
    announcements.setAttribute("aria-live", "polite");
    announcements.setAttribute("aria-atomic", "true");
    document.body.append(announcements);
    document.addEventListener("click", event => {
      const target = event.target.closest("[data-action],[data-round]");
      if (!target || target.disabled || target.closest("dialog")) return;
      if (target.tagName === "A") event.preventDefault();
      if (target.hasAttribute("data-round")) setRound(Number(target.dataset.round));
      else dispatch(target.dataset.action);
    });
    document.addEventListener("keydown", event => {
      if (dialog.open || event.altKey || event.metaKey || event.ctrlKey) return;
      const target = event.target.closest("[data-round]");
      if (!target) return;
      const key = event.key;
      if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes(key)) return;
      const index = Number(target.dataset.round);
      const next = key === "Home" ? 0 : key === "End" ? 2 : (index + (key === "ArrowRight" ? 1 : 2)) % 3;
      event.preventDefault(); setRound(next);
      $('[data-round="' + next + '"]')?.focus();
    });
    renderSound(); renderService();
    if (current) renderHearing(); else loadSample();
    refreshService().catch(error => {
      field("engine", "Server unavailable"); announce(error.message);
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
  else start();
})();
