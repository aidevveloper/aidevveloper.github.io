// YOLO26-n (MIT-YOLO weights) in the browser, seven tasks; same pre/post-processing as MIT-YOLO's tools/predict.py:
//   detect / segment / pose / obb / semantic: letterbox (long side -> S, grey 114, centred), RGB 0..1, NCHW float32
//   classify: shorter side -> S, centre crop;  depth: stretched to S x S
//   outputs (NMS-free, already top-k sorted): dets [1,K,6+E] (+ proto for segment), logits, probs, depth
"use strict";
const TASKS = {
  detect:   { label: "Detect", file: "yolo26n_coco.onnx", size: 640, names: "coco", data: "COCO, 80 classes", metric: "box AP 40.6", mb: 9.8 },
  segment:  { label: "Segment", file: "yolo26n_coco_seg.onnx", size: 640, names: "coco", data: "COCO, 80 classes", metric: "mask AP 33.8", mb: 11.0 },
  pose:     { label: "Pose", file: "yolo26n_coco_pose.onnx", size: 640, names: "person", data: "COCO person, 17 keypoints", metric: "pose AP 57.0", mb: 11.9 },
  obb:      { label: "Oriented boxes", file: "yolo26n_dota_obb.onnx", size: 1024, names: "dota", data: "DOTA aerial images, 15 classes", metric: "mAP50 76.4", mb: 10.0 },
  semantic: { label: "Semantic", file: "yolo26n_ade20k.onnx", size: 640, names: "ade20k", data: "ADE20K, 150 classes", metric: "mIoU 39.9", mb: 6.3 },
  classify: { label: "Classify", file: "yolo26n_imagenet_cls.onnx", size: 224, names: "imagenet", data: "ImageNet, 1000 classes", metric: "top-1 72.0%", mb: 11.3 },
  depth:    { label: "Depth", file: "yolo26n_nyu_depth.onnx", size: 640, names: null, data: "NYU Depth v2 (indoor), metres", metric: "δ1 0.863", mb: 20.8 },
};
const DET = ["detect", "segment", "pose", "obb"];
const COCO_EX = ["coco_000000162858.jpg", "coco_000000087144.jpg", "coco_000000371749.jpg", "coco_000000429109.jpg"];
const EXAMPLES = { obb: ["aerial_port_alacati.jpg"] };
const SKELETON = [[15, 13], [13, 11], [16, 14], [14, 12], [11, 12], [5, 11], [6, 12], [5, 6], [5, 7], [6, 8], [7, 9], [8, 10],
  [1, 2], [0, 1], [0, 2], [1, 3], [2, 4], [3, 5], [4, 6]];
// fixed colour per class (class id mod 20); semantic: 150 colours spread around the hue circle
const PALETTE = ["#e6194b", "#3cb44b", "#4363d8", "#f58231", "#911eb4", "#0fa3b1", "#f032e6", "#7cb518", "#d4a017", "#008080",
  "#9a6324", "#800000", "#2f9e44", "#808000", "#000075", "#c2185b", "#5c6bc0", "#ef6c00", "#00897b", "#6d4c41"];
const color = (c) => PALETTE[c % PALETTE.length];
const SEM = Array.from({ length: 256 }, (_, i) => hsl2rgb((i * 137.508) % 360, 0.65 + 0.25 * ((i >> 1) % 2), 0.42 + 0.14 * (i % 3) / 2));
const semColor = (c) => `rgb(${SEM[c].join(",")})`;
const TURBO = [[48, 18, 59], [70, 107, 227], [41, 187, 236], [49, 241, 152], [164, 252, 60], [237, 208, 58], [251, 128, 34], [210, 49, 5], [122, 4, 3]];

const $ = (id) => document.getElementById(id);
const out = $("out"), octx = out.getContext("2d");
const lb = document.createElement("canvas"), lctx = lb.getContext("2d", { willReadFrequently: true });
const ov = document.createElement("canvas"), ovctx = ov.getContext("2d");
let NAMESETS = null, task = "detect", custom = null, session = null, backend = "", current = null, last = null, busy = false, stream = null;
const sessions = {};

function hsl2rgb(h, s, l) {
  const k = (n) => (n + h / 30) % 12, a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [f(0), f(8), f(4)].map((v) => Math.round(v * 255));
}
function setStatus(html, cls) { $("status").innerHTML = cls ? `<span class="${cls}">${html}</span>` : html; }
const T = () => (custom ? custom : TASKS[task]);
const NAMES = () => (custom ? custom.names : NAMESETS[TASKS[task].names] || []);
const SIZE = () => T().size;
const nm = (c) => NAMES()[c] ?? String(c);

// ---------------------------------------------------------------- model loading (one session per task, kept)
async function createSession(model) {
  const tries = navigator.gpu ? ["webgpu", "wasm"] : ["wasm"];
  for (const ep of tries) {
    try {
      const s = await ort.InferenceSession.create(model, { executionProviders: [ep], graphOptimizationLevel: "all" });
      const n = SIZE();
      await s.run({ [s.inputNames[0]]: new ort.Tensor("float32", new Float32Array(3 * n * n), [1, 3, n, n]) });   // warm-up + check
      return { s, be: ep === "webgpu" ? "WebGPU" : "WebAssembly (CPU)" };
    } catch (e) { console.warn(`backend ${ep} failed`, e); }
  }
  return null;
}

async function fetchModel(url, mb) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  const total = +r.headers.get("content-length") || mb * 1e6, reader = r.body.getReader(), parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); got += value.length;
    setStatus(`Loading the ${T().label.toLowerCase()} model… ${Math.min(99, Math.round(100 * got / total))}% of ${mb.toFixed(1)} MB`);
  }
  const buf = new Uint8Array(got);
  let o = 0; for (const p of parts) { buf.set(p, o); o += p.length; }
  return buf;
}

async function loadTask() {
  const key = custom ? "custom" : task;
  session = null; window.__ready = false;
  $("mname").innerHTML = custom ? `${custom.label}, ${SIZE()}×${SIZE()} · <a href="./">default models</a>` : `YOLO26-n ${T().label.toLowerCase()}, ${SIZE()}×${SIZE()}`;
  $("mdata").textContent = custom ? `${custom.names.length} classes` : `${T().data} · ${T().metric}`;
  if (!sessions[key]) {
    setStatus(`Loading the ${T().label.toLowerCase()} model…`);
    let model;
    try { model = custom ? new Uint8Array(custom.onnx) : await fetchModel(`model/${T().file}`, T().mb); }
    catch (e) { setStatus("The model could not be downloaded: " + e.message, "err"); return; }
    setStatus("Preparing the model…");
    const r = await createSession(model);
    if (!r) { setStatus("The model could not be loaded in this browser.", "err"); return; }
    sessions[key] = r;
  }
  if ((custom ? "custom" : task) !== key) return;              // the user switched task meanwhile
  ({ s: session, be: backend } = sessions[key]);
  $("be").textContent = backend;
  setStatus("Model ready. Choose an image.", "ok");
  window.__ready = true;
  if (current && !stream && current.src instanceof HTMLImageElement) runImage(current.src);
}

// ---------------------------------------------------------------- pre-processing
function prepare(src, w, h) {
  const S = SIZE(), t = T().task || task;
  lb.width = lb.height = S;
  lctx.imageSmoothingEnabled = true; lctx.imageSmoothingQuality = "medium";
  let geo = {};
  if (t === "classify") {                                          // shorter side -> S, centre crop
    const g = S / Math.min(w, h), side = S / g;
    lctx.drawImage(src, (w - side) / 2, (h - side) / 2, side, side, 0, 0, S, S);
  } else if (t === "depth") {                                      // stretched
    lctx.drawImage(src, 0, 0, w, h, 0, 0, S, S);
  } else {                                                         // letterbox, grey border
    const g = S / Math.max(w, h), nw = Math.round(w * g), nh = Math.round(h * g);
    const left = Math.round((S - nw) / 2 - 0.1), top = Math.round((S - nh) / 2 - 0.1);
    lctx.fillStyle = "rgb(114,114,114)"; lctx.fillRect(0, 0, S, S);
    lctx.drawImage(src, 0, 0, w, h, left, top, nw, nh);
    geo = { g, left, top, nw, nh };
  }
  const px = lctx.getImageData(0, 0, S, S).data, n = S * S, x = new Float32Array(3 * n);
  for (let i = 0, j = 0; i < n; i++, j += 4) { x[i] = px[j] / 255; x[n + i] = px[j + 1] / 255; x[2 * n + i] = px[j + 2] / 255; }
  return { tensor: new ort.Tensor("float32", x, [1, 3, S, S]), geo };
}

// ---------------------------------------------------------------- inference + decoding (original image pixels)
async function infer(src, w, h) {
  const t = T().task || task, { tensor, geo } = prepare(src, w, h);
  const t0 = performance.now();
  const res = await session.run({ [session.inputNames[0]]: tensor });
  const ms = performance.now() - t0;
  const o = (name, i) => res[name] || res[session.outputNames[i]];
  const r = { task: t, w, h, geo };
  if (DET.includes(t)) {
    const y = o("dets", 0), [, K, C] = y.dims, d = y.data, cl = (v, m) => Math.max(0, Math.min(m, v));
    const ux = (v) => cl((v - geo.left) / geo.g, w), uy = (v) => cl((v - geo.top) / geo.g, h);
    r.dets = [];
    for (let k = 0; k < K; k++) {
      const b = k * C, s = d[b + 4];
      if (s < 0.05) break;                                         // rows are sorted by score
      const e = { score: s, cls: Math.round(d[b + 5]) };
      if (t === "obb") {                                           // x, y, w, h, score, class, theta -> corners (cv2.boxPoints)
        const cx = d[b], cy = d[b + 1], bw = d[b + 2], bh = d[b + 3], th = d[b + 6];
        const c = Math.cos(th) * 0.5, sn = Math.sin(th) * 0.5;
        const p0 = [cx - sn * bh - c * bw, cy + c * bh - sn * bw], p1 = [cx + sn * bh - c * bw, cy - c * bh - sn * bw];
        e.poly = [p0, p1, [2 * cx - p0[0], 2 * cy - p0[1]], [2 * cx - p1[0], 2 * cy - p1[1]]].map(([a, q]) => [ux(a), uy(q)]);
        e.cx = (cx - geo.left) / geo.g; e.cy = (cy - geo.top) / geo.g; e.bw = bw / geo.g; e.bh = bh / geo.g;
        e.deg = ((th * 180 / Math.PI) % 180 + 180) % 180;
      } else {
        e.x1 = ux(d[b]); e.y1 = uy(d[b + 1]); e.x2 = ux(d[b + 2]); e.y2 = uy(d[b + 3]);
        e.bx = [d[b], d[b + 1], d[b + 2], d[b + 3]];               // input pixels (mask crop)
        if (t === "pose") {
          e.kpts = [];
          for (let j = 6; j + 2 < C; j += 3) e.kpts.push([ux(d[b + j]), uy(d[b + j + 1]), d[b + j + 2]]);
        }
        if (t === "segment") e.coef = d.slice(b + 6, b + C);
      }
      r.dets.push(e);
    }
    if (t === "segment") r.proto = o("proto", 1);
  } else if (t === "semantic") {
    r.logits = o("logits", 0);
  } else if (t === "classify") {
    const p = o("probs", 0).data, idx = Array.from(p.keys()).sort((a, b) => p[b] - p[a]).slice(0, 5);
    r.top = idx.map((i) => ({ cls: i, p: p[i] }));
  } else if (t === "depth") {
    r.depth = o("depth", 0);
  }
  return { r, ms };
}

// ---------------------------------------------------------------- drawing
function maskOverlay(r, shown) {                                     // segment: sigmoid(coef @ proto) > 0.5 inside the box
  const [, M, mh, mw] = r.proto.dims, P = r.proto.data, sc = SIZE() / mw;
  ov.width = mw; ov.height = mh;
  const img = ovctx.createImageData(mw, mh), px = img.data;
  for (const d of shown) {
    const x1 = Math.max(0, Math.floor(d.bx[0] / sc)), y1 = Math.max(0, Math.floor(d.bx[1] / sc));
    const x2 = Math.min(mw, Math.ceil(d.bx[2] / sc)), y2 = Math.min(mh, Math.ceil(d.bx[3] / sc));
    const [cr, cg, cb] = hex(color(d.cls));
    let area = 0;
    for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) {
      const p = y * mw + x;
      let v = 0;
      for (let m = 0; m < M; m++) v += d.coef[m] * P[m * mh * mw + p];
      if (v > 0) { const q = p * 4; px[q] = cr; px[q + 1] = cg; px[q + 2] = cb; px[q + 3] = 140; area++; }
    }
    d.area = area * sc * sc / (r.geo.g * r.geo.g) / (r.w * r.h);   // share of the image
  }
  ovctx.putImageData(img, 0, 0);
  const g = r.geo;
  octx.imageSmoothingEnabled = true;
  octx.drawImage(ov, g.left / sc, g.top / sc, g.nw / sc, g.nh / sc, 0, 0, r.w, r.h);
}

function semanticOverlay(r) {                                       // logits [1, C, h, w] -> argmax per cell of the image area
  const [, C, lh, lw] = r.logits.dims, L = r.logits.data, g = r.geo, sc = SIZE() / lw;
  const ow = Math.max(1, Math.round(g.nw / sc * 2)), oh = Math.max(1, Math.round(g.nh / sc * 2));   // 2x the logit grid
  ov.width = ow; ov.height = oh;
  const img = ovctx.createImageData(ow, oh), px = img.data, counts = new Float64Array(C), hw = lh * lw;
  for (let y = 0; y < oh; y++) {
    const fy = Math.min(lh - 1, Math.max(0, (g.top + (y + 0.5) * g.nh / oh) / sc - 0.5)), y0 = Math.floor(fy), y1 = Math.min(lh - 1, y0 + 1), wy = fy - y0;
    for (let x = 0; x < ow; x++) {
      const fx = Math.min(lw - 1, Math.max(0, (g.left + (x + 0.5) * g.nw / ow) / sc - 0.5)), x0 = Math.floor(fx), x1 = Math.min(lw - 1, x0 + 1), wx = fx - x0;
      const a = y0 * lw + x0, b = y0 * lw + x1, c = y1 * lw + x0, d = y1 * lw + x1;
      const wa = (1 - wx) * (1 - wy), wb = wx * (1 - wy), wc = (1 - wx) * wy, wd = wx * wy;
      let best = -Infinity, bi = 0;
      for (let k = 0, o = 0; k < C; k++, o += hw) {
        const v = wa * L[o + a] + wb * L[o + b] + wc * L[o + c] + wd * L[o + d];
        if (v > best) { best = v; bi = k; }
      }
      counts[bi]++;
      const q = (y * ow + x) * 4, col = SEM[bi];
      px[q] = col[0]; px[q + 1] = col[1]; px[q + 2] = col[2]; px[q + 3] = 150;
    }
  }
  ovctx.putImageData(img, 0, 0);
  octx.imageSmoothingEnabled = false;
  octx.drawImage(ov, 0, 0, ow, oh, 0, 0, r.w, r.h);
  octx.imageSmoothingEnabled = true;
  const n = ow * oh;
  r.classes = Array.from(counts.keys()).filter((k) => counts[k] > 0).sort((a, b) => counts[b] - counts[a]).map((k) => ({ cls: k, share: counts[k] / n }));
}

function turbo(v) {
  const x = Math.max(0, Math.min(1, v)) * (TURBO.length - 1), i = Math.min(TURBO.length - 2, Math.floor(x)), f = x - i;
  return TURBO[i].map((c, k) => Math.round(c + f * (TURBO[i + 1][k] - c)));
}

function depthImage(r) {                                            // near = warm, far = cool, scaled to this image
  const [, , dh, dw] = r.depth.dims, D = r.depth.data, s = Array.from(D).sort((a, b) => a - b);
  const lo = s[Math.floor(0.02 * (s.length - 1))], hi = s[Math.floor(0.98 * (s.length - 1))];
  r.stats = { min: s[0], median: s[Math.floor(s.length / 2)], max: s[s.length - 1], lo, hi };
  ov.width = dw; ov.height = dh;
  const img = ovctx.createImageData(dw, dh), px = img.data;
  for (let i = 0; i < dw * dh; i++) {
    const c = turbo(1 - (D[i] - lo) / Math.max(hi - lo, 1e-6)), q = i * 4;
    px[q] = c[0]; px[q + 1] = c[1]; px[q + 2] = c[2]; px[q + 3] = 255;
  }
  ovctx.putImageData(img, 0, 0);
}

const hex = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));

function label(text, x, y, c, fs, lw, w) {
  const tw = octx.measureText(text).width + 8, th = fs + 6;
  const ly = y - th >= 0 ? y - th : y, lx = Math.max(0, Math.min(x - lw / 2, w - tw));
  octx.fillStyle = c; octx.fillRect(lx, ly, tw, th);
  octx.fillStyle = "#fff"; octx.fillText(text, lx + 4, ly + 3);
}

function draw(src, r) {
  const { w, h } = r, t = r.task, depth = t === "depth";
  out.width = depth ? 2 * w : w; out.height = h;
  octx.drawImage(src, 0, 0, w, h);
  const th = +$("th").value, lw = Math.max(2, Math.round(Math.max(w, h) / 400)), fs = Math.max(12, Math.round(Math.max(w, h) / 50));
  octx.font = `600 ${fs}px system-ui, sans-serif`; octx.textBaseline = "top";
  if (DET.includes(t)) {
    const shown = r.dets.filter((d) => d.score >= th);
    if (t === "segment" && shown.length) maskOverlay(r, shown);
    for (const d of shown) {
      const c = color(d.cls);
      octx.strokeStyle = c; octx.lineWidth = lw;
      if (t === "obb") {
        octx.beginPath(); d.poly.forEach(([x, y], i) => (i ? octx.lineTo(x, y) : octx.moveTo(x, y))); octx.closePath(); octx.stroke();
        continue;
      }
      octx.strokeRect(d.x1, d.y1, d.x2 - d.x1, d.y2 - d.y1);
      if (t === "pose") {
        octx.lineWidth = lw + 1; octx.lineCap = "round";
        for (const [a, b] of SKELETON) {
          const p = d.kpts[a], q = d.kpts[b];
          if (p && q && p[2] > 0.5 && q[2] > 0.5) { octx.beginPath(); octx.moveTo(p[0], p[1]); octx.lineTo(q[0], q[1]); octx.stroke(); }
        }
        octx.fillStyle = "#fff";
        for (const [x, y, v] of d.kpts) if (v > 0.5) { octx.beginPath(); octx.arc(x, y, lw + 2, 0, 2 * Math.PI); octx.fill(); }
      }
    }
    for (const d of shown) {                                        // labels last, on top of the masks and lines
      if (t === "obb") {
        const x = Math.min(...d.poly.map((p) => p[0])), y = Math.min(...d.poly.map((p) => p[1]));
        label(`${nm(d.cls)} ${d.score.toFixed(2)}`, x, y, color(d.cls), fs, lw, w);
      } else label(`${nm(d.cls)} ${d.score.toFixed(2)}`, d.x1, d.y1, color(d.cls), fs, lw, w);
    }
    return shown;
  }
  if (t === "semantic") {
    semanticOverlay(r);
    return r.classes;
  }
  if (t === "classify") {
    const p = r.top[0];
    label(`${nm(p.cls)} ${(p.p * 100).toFixed(0)}%`, lw, fs + 6 + lw, "#2563eb", fs, lw, w);
    return r.top;
  }
  depthImage(r);
  octx.imageSmoothingEnabled = true;
  octx.drawImage(ov, 0, 0, ov.width, ov.height, w, 0, w, h);
  return [r.stats];
}

// ---------------------------------------------------------------- table + summary
const HEAD = {
  detect: ["#", "Class", "Score", "x1", "y1", "x2", "y2"],
  segment: ["#", "Class", "Score", "x1", "y1", "x2", "y2", "Area"],
  pose: ["#", "Class", "Score", "x1", "y1", "x2", "y2", "Keypoints"],
  obb: ["#", "Class", "Score", "cx", "cy", "w", "h", "Angle"],
  semantic: ["#", "Class", "Share of image"],
  classify: ["#", "Class", "Probability"],
  depth: ["", "Metres"],
};
const sw = (c) => `<span class="sw" style="background:${c}"></span>`;
const pct = (v) => `${(v * 100).toFixed(v < 0.1 ? 1 : 0)}%`;

function table(r, shown) {
  const t = r.task;
  $("thead").innerHTML = "<tr>" + HEAD[t].map((x, i) => `<th${i > 1 || (t === "depth" && i) ? ' class="n"' : ""}>${x}</th>`).join("") + "</tr>";
  let rows = [], summary = "";
  if (DET.includes(t)) {
    const f = (v) => v.toFixed(0);
    rows = shown.map((d, i) => {
      const base = `<td>${i + 1}</td><td>${sw(color(d.cls))}${nm(d.cls)}</td><td class="n">${d.score.toFixed(3)}</td>`;
      if (t === "obb") return base + `<td class="n">${f(d.cx)}</td><td class="n">${f(d.cy)}</td><td class="n">${f(d.bw)}</td><td class="n">${f(d.bh)}</td><td class="n">${d.deg.toFixed(0)}°</td>`;
      let extra = "";
      if (t === "segment") extra = `<td class="n">${pct(d.area || 0)}</td>`;
      if (t === "pose") extra = `<td class="n">${d.kpts.filter((k) => k[2] > 0.5).length} / ${d.kpts.length}</td>`;
      return base + `<td class="n">${f(d.x1)}</td><td class="n">${f(d.y1)}</td><td class="n">${f(d.x2)}</td><td class="n">${f(d.y2)}</td>` + extra;
    });
    const cnt = {};
    shown.forEach((d) => (cnt[nm(d.cls)] = (cnt[nm(d.cls)] || 0) + 1));
    summary = shown.length
      ? `${shown.length} object${shown.length > 1 ? "s" : ""}: ` + Object.entries(cnt).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${v} ${k}`).join(", ")
      : t === "obb" ? "No objects above the threshold. This model is trained on aerial images: try a photo taken from above." : "No objects above the threshold.";
  } else if (t === "semantic") {
    const big = shown.filter((c) => c.share >= 0.005);
    rows = big.map((c, i) => `<td>${i + 1}</td><td>${sw(semColor(c.cls))}${nm(c.cls)}</td><td class="n">${pct(c.share)}</td>`);
    summary = `${big.length} classes: ` + big.slice(0, 5).map((c) => `${nm(c.cls)} ${pct(c.share)}`).join(", ") + (big.length > 5 ? ", …" : "");
  } else if (t === "classify") {
    rows = shown.map((c, i) => `<td>${i + 1}</td><td>${nm(c.cls)}</td><td class="n">${(c.p * 100).toFixed(1)}%</td>`);
    summary = `Top-1: ${nm(shown[0].cls)} (${(shown[0].p * 100).toFixed(1)}%)`;
  } else {
    const s = shown[0], m = (v) => v.toFixed(2);
    rows = [`<td>Nearest</td><td class="n">${m(s.min)}</td>`, `<td>Median</td><td class="n">${m(s.median)}</td>`, `<td>Farthest</td><td class="n">${m(s.max)}</td>`];
    const grad = [...TURBO].reverse().map((c, i) => `rgb(${c.join(",")}) ${(100 * i / (TURBO.length - 1)).toFixed(0)}%`).join(",");
    summary = `<div class="scale"><span>${m(s.lo)} m · near</span><i style="background:linear-gradient(90deg,${grad})"></i><span>far · ${m(s.hi)} m</span></div>` +
      `<div class="note" style="margin-top:6px">Trained on indoor rooms (NYU, up to ~10 m); outdoor distances are rough.</div>`;
  }
  $("rows").innerHTML = rows.map((x) => `<tr>${x}</tr>`).join("");
  $("tw").hidden = rows.length === 0;
  $("summary").innerHTML = summary;
}

function show(src, r) {
  $("ph").hidden = true; out.hidden = false;
  current = { src, r }; last = r;
  table(r, draw(src, r));
}

function resultJSON(r) {
  if (DET.includes(r.task)) return r.dets.filter((d) => d.score >= +$("th").value).map((d) => ({ cls: nm(d.cls), score: +d.score.toFixed(3) }));
  if (r.task === "semantic") return r.classes.slice(0, 8).map((c) => ({ cls: nm(c.cls), share: +c.share.toFixed(4) }));
  if (r.task === "classify") return r.top.map((c) => ({ cls: nm(c.cls), p: +c.p.toFixed(4) }));
  return r.stats;
}

async function runImage(img) {
  if (!session || busy) return;
  stopCam();
  busy = true;
  try {
    const w = img.naturalWidth, h = img.naturalHeight;
    const { r, ms } = await infer(img, w, h);
    $("ms").textContent = `${ms.toFixed(1)} ms`;
    $("sz").textContent = `${w}×${h}`;
    show(img, r);
    window.__result = { task: r.task, ms, backend, result: resultJSON(r) };
  } catch (e) {
    console.error(e); setStatus("Inference failed: " + e.message, "err");
  } finally { busy = false; }
}

function loadUrl(url) {
  const img = new Image();
  img.onload = () => runImage(img);
  img.onerror = () => setStatus("This file could not be read as an image.", "err");
  img.src = url;
}

// camera: one inference per animation frame, as fast as the backend allows
async function startCam() {
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment", width: { ideal: 1280 } }, audio: false });
  } catch (e) { setStatus("Camera not available: " + e.message, "err"); return; }
  const v = $("video"); v.srcObject = stream; await v.play();
  $("cam").textContent = "Stop camera";
  const loop = async () => {
    if (!stream) return;
    if (!busy && session && v.videoWidth) {
      busy = true;
      try {
        const { r, ms } = await infer(v, v.videoWidth, v.videoHeight);
        $("ms").textContent = `${ms.toFixed(1)} ms (${(1000 / ms).toFixed(0)} fps max)`;
        $("sz").textContent = `${v.videoWidth}×${v.videoHeight} (camera)`;
        show(v, r);
      } catch (e) { console.warn(e); } finally { busy = false; }
    }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}
function stopCam() {
  if (!stream) return;
  stream.getTracks().forEach((t) => t.stop()); stream = null;
  $("cam").textContent = "Start camera";
}

// ---------------------------------------------------------------- UI
function renderExamples() {
  const list = EXAMPLES[T().task || task] || COCO_EX;
  $("examples").innerHTML = "";
  for (const name of list) {
    const b = document.createElement("button"); b.title = name; b.setAttribute("aria-label", `Example ${name}`);
    b.innerHTML = `<img src="examples/${name}" alt="" loading="lazy">`;
    b.addEventListener("click", () => loadUrl(`examples/${name}`));
    $("examples").appendChild(b);
  }
}

function setTask(t, push = true) {
  if (!TASKS[t]) t = "detect";
  task = t;
  $("tasks").querySelectorAll("button").forEach((b) => { b.classList.toggle("on", b.dataset.task === t); b.setAttribute("aria-selected", b.dataset.task === t); });
  $("thwrap").hidden = !DET.includes(t);
  $("otitle").textContent = { detect: "Detections", segment: "Masks", pose: "Keypoints", obb: "Rotated boxes", semantic: "Classes per pixel", classify: "Top-5 classes", depth: "Depth (image · depth map)" }[t];
  if (push) { const q = new URLSearchParams(location.search); q.set("task", t); history.replaceState(null, "", `?${q}`); }
  const keep = current && !stream && current.src instanceof HTMLImageElement && !(EXAMPLES[t] || EXAMPLES[current.r.task]);
  if (!keep) { current = null; $("ph").hidden = false; out.hidden = true; $("tw").hidden = true; $("summary").textContent = ""; }
  renderExamples();
  loadTask();
}

$("th").addEventListener("input", () => {
  $("thv").textContent = (+$("th").value).toFixed(2);
  if (current && !stream) table(current.r, draw(current.src, current.r));
});
$("file").addEventListener("change", (e) => { const f = e.target.files[0]; if (f) loadUrl(URL.createObjectURL(f)); e.target.value = ""; });
const drop = $("drop");
["dragenter", "dragover"].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add("on"); }));
["dragleave", "drop"].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove("on"); }));
drop.addEventListener("drop", (e) => { const f = e.dataTransfer.files[0]; if (f) loadUrl(URL.createObjectURL(f)); });
$("cam").addEventListener("click", () => (stream ? stopCam() : session && startCam()));
// paste: an image copied anywhere (a file, a screenshot, "Copy image" in a browser) goes in with Ctrl+V; it is not kept
document.addEventListener("paste", (e) => {
  const it = [...(e.clipboardData?.items || [])].find((i) => i.kind === "file" && i.type.startsWith("image/"));
  if (!it) return;
  e.preventDefault();
  stopCam();
  loadUrl(URL.createObjectURL(it.getAsFile()));
});

(async function start() {
  ort.env.wasm.wasmPaths = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/";
  const q = new URLSearchParams(location.search);
  if (q.get("model") === "custom") {                                 // a model exported on the Export page
    const m = await ModelStore.get().catch(() => null);
    if (!m) { setStatus("No exported model in this browser. Export one on the Export page first.", "err"); return; }
    custom = { onnx: m.onnx, names: m.names || [], size: m.imgsz, task: m.task || "detect", label: m.label };
    custom.label_ = TASKS[custom.task].label;
    task = custom.task;
    $("tasks").innerHTML = `<button class="on" disabled>${TASKS[custom.task].label} · your model</button>`;
    setTask(task, false);
  } else {
    NAMESETS = await (await fetch("model/names.json")).json();
    $("tasks").innerHTML = Object.entries(TASKS).map(([k, v]) => `<button role="tab" data-task="${k}">${v.label}</button>`).join("");
    $("tasks").addEventListener("click", (e) => { const b = e.target.closest("button"); if (b && b.dataset.task !== task) { stopCam(); setTask(b.dataset.task); } });
    setTask(q.get("task") || "detect", false);
  }
  // automated check: ?task=<t>&autotest=examples/<file> runs that image once the model is ready and writes the result as JSON
  const autotest = q.get("autotest");
  if (!autotest) return;
  while (!window.__ready) await new Promise((r) => setTimeout(r, 200));
  const img = new Image(); img.src = autotest; await img.decode();
  await runImage(img);
  const pre = document.createElement("pre"); pre.id = "autotest"; pre.hidden = true;
  pre.textContent = JSON.stringify(window.__result); document.body.appendChild(pre);
})();
