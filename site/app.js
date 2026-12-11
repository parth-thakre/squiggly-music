// The public gallery uses only recordings of Navidrome’s demo library.
(function () {
  "use strict";

  var doc = document;
  var gallery = doc.getElementById("gallery");
  var screen = gallery.querySelector(".screen");
  var image = screen.querySelector("img");
  var sleeves = gallery.querySelectorAll(".sleeves a");
  var index = 0;
  sleeves[0].dataset.description = image.alt;

  // Without JavaScript the four sleeves still link to the full-size screenshots.
  function show(next) {
    index = (next + sleeves.length) % sleeves.length;
    var selected = sleeves[index];
    var name = selected.getAttribute("aria-label");
    sleeves.forEach(function (link) { link.removeAttribute("aria-current"); });
    selected.setAttribute("aria-current", "true");
    gallery.closest(".showcase").dataset.view = name;
    image.src = screen.href = selected.href;
    image.alt = selected.dataset.description;
    screen.setAttribute("aria-label", "Enlarge " + name + " screenshot");
    gallery.querySelector('[role="status"]').textContent = image.alt;
  }

  sleeves.forEach(function (link, i) {
    link.addEventListener("click", function (event) {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      show(i);
    });
  });
  gallery.querySelectorAll("button").forEach(function (button) {
    button.hidden = false;
    button.addEventListener("click", function () {
      show(index + (button.classList.contains("prev") ? -1 : 1));
    });
  });
  gallery.addEventListener("keydown", function (event) {
    if (event.altKey || event.metaKey || event.ctrlKey) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    show(index + (event.key === "ArrowLeft" ? -1 : 1));
    if (event.target.closest(".sleeves")) sleeves[index].focus();
  });

  var start;
  screen.addEventListener("touchstart", function (event) {
    var touch = event.touches[0];
    start = event.touches.length === 1 ? { x: touch.clientX, y: touch.clientY } : null;
  }, { passive: true });
  screen.addEventListener("touchcancel", function () { start = null; });
  screen.addEventListener("touchend", function (event) {
    if (!start) return;
    var dx = event.changedTouches[0].clientX - start.x;
    var dy = event.changedTouches[0].clientY - start.y;
    start = null;
    if (Math.abs(dx) > Math.max(40, Math.abs(dy))) {
      if (event.cancelable) event.preventDefault();
      show(index + (dx < 0 ? 1 : -1));
    }
  });

  /* ---------- Downloads ---------- */

  var API = "https://api.github.com/repos/parth-thakre/squiggly-music/releases/latest";
  var PATTERNS = {
    setup: /-windows-x64-setup\.exe$/i,
    portable: /-windows-x64-portable\.exe$/i,
    rpm: /\.x86_64\.rpm$/i,
    deb: /_amd64\.deb$/i,
    appimage: /-x86_64\.AppImage$/i,
    apk: /-android\.apk$/i,
    macArm: /-macos-arm64\.zip$/i,
    macIntel: /-macos-x64\.zip$/i,
    sums: /^SHA256SUMS$/
  };

  function platform() {
    var ua = navigator.userAgent || "";
    var p = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || "";
    if (/Android/i.test(p + ua)) return "android";
    // iPads in desktop mode say they are Macs, but have a touch screen.
    if (/iPhone|iPad|iPod/i.test(p + ua)) return "other";
    if (/Mac/i.test(p) || /Macintosh/i.test(ua)) return (navigator.maxTouchPoints || 0) > 1 ? "other" : "mac";
    if (/win/i.test(p) || /Windows/i.test(ua)) return "windows";
    if (/Linux/i.test(p + ua)) return "linux";
    return "other";
  }

  // The Linux button takes the package for the visitor's distribution when the browser names it
  // (Firefox as Ubuntu and Fedora ship it does; Chrome doesn't), and the AppImage otherwise.
  function linuxFlavour() {
    var ua = navigator.userAgent || "";
    if (/Ubuntu|Debian|Mint|Pop!?_?OS/i.test(ua)) return "deb";
    if (/Fedora/i.test(ua)) return "rpm";
    return "appimage";
  }
  PATTERNS.linux = PATTERNS[linuxFlavour()];

  // The visitor's system gets the one filled button, and its files lead the list. The other
  // systems follow as a quiet "Also for" line. Anything without a build (an iPhone, an iPad)
  // gets Windows, the page's own first choice.
  var os = platform();
  doc.querySelectorAll("[data-cta]").forEach(function (cta) {
    var mine = cta.querySelector('[data-os="' + os + '"]') || cta.querySelector(".btn");
    var also = doc.createElement("span");
    also.className = "also";
    also.textContent = "Also for";
    cta.querySelectorAll(".btn").forEach(function (btn) {
      btn.classList.toggle("primary", btn === mine);
      if (btn !== mine) { btn.textContent = btn.getAttribute("data-name"); also.appendChild(btn); }
    });
    cta.insertBefore(mine, cta.firstChild);
    cta.appendChild(also);
    cta.classList.add("picked");
  });
  if (os !== "other") {
    doc.querySelectorAll(".files").forEach(function (list) {
      var rows = list.querySelectorAll('[data-os="' + os + '"]');
      for (var i = rows.length - 1; i >= 0; i--) list.insertBefore(rows[i], list.firstChild);
    });
  }

  function setText(selector, text) {
    var nodes = doc.querySelectorAll(selector);
    for (var i = 0; i < nodes.length; i++) nodes[i].textContent = text;
  }

  function fill(release) {
    var assets = release.assets || [];
    var version = String(release.tag_name || release.name || "").replace(/^v/, "");
    if (version) setText("[data-version]", version);
    Object.keys(PATTERNS).forEach(function (key) {
      var asset = null;
      for (var i = 0; i < assets.length; i++) if (PATTERNS[key].test(assets[i].name)) { asset = assets[i]; break; }
      // Only a github.com link replaces the release page; anything else stays as it is.
      if (!asset || !/^https:\/\/github\.com\//.test(String(asset.browser_download_url))) return;
      var links = doc.querySelectorAll('[data-asset="' + key + '"]');
      for (var j = 0; j < links.length; j++) links[j].href = asset.browser_download_url;
      // Only the data-file element changes. What the file needs sits beside it and stays.
      var file = doc.querySelector('[data-file="' + key + '"]');
      if (file) file.textContent = asset.name + (asset.size > 1000000 ? ", " + Math.round(asset.size / 1000000) + " MB" : "");
    });
  }

  // Each Mac zip runs on one CPU, so a Mac's button only points at a zip once the CPU is known.
  // Chromium browsers can say whether it's Apple silicon or Intel. Safari and Firefox can't (every
  // Mac's user agent says Intel), and a browser may refuse or leave the answer empty; then the
  // button becomes two, one for each CPU. Elsewhere "Also for macOS" keeps the release page.
  function macChip() {
    var data = navigator.userAgentData;
    if (!data || typeof data.getHighEntropyValues !== "function") return Promise.resolve("");
    return Promise.resolve()
      .then(function () { return data.getHighEntropyValues(["architecture"]); })
      .then(function (values) {
        var arch = values && values.architecture;
        return arch === "arm" ? "macArm" : arch === "x86" ? "macIntel" : "";
      }, function () { return ""; });
  }

  function macButtons(chip) {
    doc.querySelectorAll('.btn.primary[data-os="mac"]').forEach(function (btn) {
      if (chip) { btn.setAttribute("data-asset", chip); return; }
      var pair = doc.createElement("span");
      pair.className = "pair";
      var intel = btn.cloneNode(false);
      btn.setAttribute("data-asset", "macArm");
      btn.textContent = "Download for Apple silicon";
      intel.setAttribute("data-asset", "macIntel");
      intel.textContent = "Download for Intel";
      var hint = doc.createElement("span");
      hint.className = "hint";
      hint.textContent = "About This Mac lists a Chip on Apple silicon and a Processor on Intel.";
      btn.parentNode.insertBefore(pair, btn);
      pair.appendChild(btn);
      pair.appendChild(intel);
      pair.parentNode.insertBefore(hint, pair.nextSibling);
    });
    if (chip !== "macIntel") return;
    doc.querySelectorAll(".files").forEach(function (list) {
      var row = list.querySelector('[data-os="mac"] [data-asset="macIntel"]');
      if (row) list.insertBefore(row.closest("div"), list.firstChild);
    });
  }

  var ready = os === "mac" ? macChip().then(macButtons) : Promise.resolve();
  if (typeof fetch === "function") {
    ready
      .then(function () { return fetch(API, { headers: { Accept: "application/vnd.github+json" } }); })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (release) { if (release) fill(release); })
      .catch(function () { /* the links already point at the release page */ });
  }
})();
