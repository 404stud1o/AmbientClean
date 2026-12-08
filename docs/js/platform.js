// Works out what the visitor is on, so the page can show the right setup
// advice for the local engine (Windows + NVIDIA, Apple Silicon Mac, ...).
//
// Order of evidence: User-Agent Client Hints (Chromium; gives the real CPU
// architecture), then the WebGPU adapter's vendor, then the WebGL renderer
// string, then the plain user-agent. Every step is best effort.

export async function detectPlatform() {
  const ua = navigator.userAgent;
  const uad = navigator.userAgentData;
  const p = {
    os: "other", arch: null, mobile: false,
    browser: "other", browserVersion: 0,
    webgpu: false, gpuVendor: null, gpuName: null,
  };

  // ---- operating system
  if (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) p.os = "ios"; // iPadOS claims to be a Mac
  else if (/Android/.test(ua)) p.os = "android";
  else if (/Windows/.test(ua)) p.os = "windows";
  else if (/Macintosh|Mac OS X/.test(ua)) p.os = "mac";
  else if (/CrOS/.test(ua)) p.os = "chromeos";
  else if (/Linux|X11/.test(ua)) p.os = "linux";
  p.mobile = uad?.mobile ?? (p.os === "ios" || p.os === "android");

  // ---- browser
  const m = ua.match(/Edg\/(\d+)/) ? ["edge", ua.match(/Edg\/(\d+)/)[1]]
    : ua.match(/Firefox\/(\d+)/) ? ["firefox", ua.match(/Firefox\/(\d+)/)[1]]
    : ua.match(/(?:Chrome|CriOS)\/(\d+)/) ? ["chrome", ua.match(/(?:Chrome|CriOS)\/(\d+)/)[1]]
    : ua.match(/Version\/(\d+).*Safari/) ? ["safari", ua.match(/Version\/(\d+)/)[1]]
    : ["other", 0];
  p.browser = m[0]; p.browserVersion = +m[1];

  // ---- CPU architecture (Chromium tells us directly)
  if (uad?.getHighEntropyValues) {
    try {
      const h = await uad.getHighEntropyValues(["architecture", "bitness"]);
      if (h.architecture) p.arch = h.architecture === "arm" ? "arm" : "x86";
    } catch { /* hint refused */ }
  }

  // ---- GPU (WebGPU adapter; ask for the fast GPU on dual-GPU laptops)
  try {
    const adapter = navigator.gpu && (await navigator.gpu.requestAdapter({ powerPreference: "high-performance" }));
    if (adapter) {
      p.webgpu = true;
      const info = adapter.info || (await adapter.requestAdapterInfo?.()) || {};
      p.gpuVendor = (info.vendor || "").toLowerCase() || null;
      p.gpuName = info.description || info.device || null;
    }
  } catch { /* no WebGPU */ }

  if (!p.gpuVendor) {
    try {
      const gl = document.createElement("canvas").getContext("webgl");
      const ext = gl?.getExtension("WEBGL_debug_renderer_info");
      const r = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : "";
      if (r) {
        p.gpuName ||= r;
        p.gpuVendor = /nvidia|geforce|rtx|gtx/i.test(r) ? "nvidia" : /amd|radeon/i.test(r) ? "amd"
          : /intel/i.test(r) ? "intel" : /apple m\d/i.test(r) ? "apple" : null;
      }
    } catch { /* ignore */ }
  }

  // ---- Mac: Apple Silicon or Intel? An Apple GPU means Apple Silicon.
  if (p.os === "mac" && !p.arch) {
    if (p.gpuVendor === "apple") p.arch = "arm";
    else if (["intel", "amd", "nvidia"].includes(p.gpuVendor)) p.arch = "x86";
  }
  return p;
}

export const OS_NAMES = {
  windows: "Windows", mac: "macOS", ios: "iPhone / iPad", android: "Android",
  linux: "Linux", chromeos: "ChromeOS", other: "your device",
};

/** A one-line description, e.g. "Windows · Chrome 142 · NVIDIA GPU (WebGPU)". */
export function describe(p) {
  const parts = [OS_NAMES[p.os]];
  if (p.os === "mac" && p.arch) parts[0] += p.arch === "arm" ? " (Apple Silicon)" : " (Intel)";
  const b = { chrome: "Chrome", edge: "Edge", firefox: "Firefox", safari: "Safari", other: "Browser" }[p.browser];
  parts.push(p.browserVersion ? `${b} ${p.browserVersion}` : b);
  const gpu = p.gpuVendor && p.gpuVendor !== "apple" ? `${p.gpuVendor.toUpperCase()} GPU` : p.gpuVendor === "apple" ? "Apple GPU" : "GPU";
  parts.push(p.webgpu ? `${gpu} via WebGPU` : "no WebGPU (CPU only)");
  return parts.join(" · ");
}

/**
 * Setup advice for this platform.
 * Returns { recommend: "local" | "browser", localSupported, title, body (HTML), steps (HTML list items) }.
 */
export function advice(p) {
  const zip = "downloads/404stud1o-AmbientClean-LocalEngine.zip";
  const gpuBrowser = p.webgpu
    ? "Your browser can use your GPU, so the in-browser engine works without installing anything."
    : browserTip(p);

  if (p.os === "windows") {
    const nvidia = p.gpuVendor === "nvidia";
    return {
      recommend: nvidia ? "local" : "browser",
      localSupported: true,
      title: nvidia ? "Windows with an NVIDIA GPU: the local engine is recommended"
                    : "Windows: the in-browser engine is the easy choice",
      body: nvidia
        ? "The local engine runs the AI natively on your NVIDIA card with CUDA. It's typically several times faster than the browser and unlocks the <b>Best</b> quality models."
        : `${gpuBrowser} The local engine still works on Windows without an NVIDIA card, but it runs on the CPU there, so it's mainly useful for the <b>Best</b> quality models.`,
      steps: [
        `<a href="${zip}" download>Download the local engine</a> (small ZIP) and unzip it anywhere.`,
        "Install <a href=\"https://www.python.org/downloads/windows/\" target=\"_blank\" rel=\"noopener\">Python 3.12</a> if you don't have it (tick <i>Add python.exe to PATH</i>).",
        "Double-click <code>start-windows.bat</code>. The first run downloads about 3 GB (PyTorch with CUDA) and takes 5 to 15 minutes. If Windows SmartScreen warns you, choose <i>More info → Run anyway</i>.",
        "Leave that window open, come back here and press <b>Connect</b>.",
      ],
    };
  }

  if (p.os === "mac") {
    const appleSteps = [
      `<a href="${zip}" download>Download the local engine</a>. Safari unzips it into <i>Downloads</i> for you.`,
      "Install <a href=\"https://www.python.org/downloads/macos/\" target=\"_blank\" rel=\"noopener\">Python 3.12</a> if you don't have it.",
      "Open <b>Terminal</b> and paste:<br><code class=\"copy\">cd ~/Downloads/404stud1o-AmbientClean-LocalEngine &amp;&amp; bash start-mac.command</code><br>(Running it from Terminal avoids macOS blocking a downloaded script.) The first run downloads about 1.5 GB.",
      "Leave Terminal open, come back here and press <b>Connect</b>.",
    ];
    if (p.arch === "x86") {
      return {
        recommend: "browser", localSupported: false,
        title: "Intel Mac: use the in-browser engine",
        body: `The local engine needs an Apple Silicon Mac (M1 or newer): current PyTorch no longer supports Intel Macs. ${gpuBrowser}`,
        steps: [],
      };
    }
    return {
      recommend: "browser", localSupported: true,
      title: p.arch === "arm" ? "Apple Silicon Mac: the browser engine is enough"
                              : "Mac: the browser engine is enough",
      body: `${gpuBrowser} On Apple Silicon the browser already uses the GPU well, so the local engine (Apple Metal) mainly adds the slower <b>Best</b> quality models and hiss removal.`
        + (p.arch ? "" : " <i>Local engine is for Apple Silicon only. Not sure which you have? Apple menu → About This Mac → Chip.</i>"),
      steps: appleSteps,
    };
  }

  if (p.os === "ios" || p.os === "android") {
    return {
      recommend: "browser", localSupported: false,
      title: "Phone or tablet: works, but keep clips short",
      body: `${gpuBrowser} Phones have little memory and slow down when hot, so clips of a few minutes work best. For long concerts, use a computer.`,
      steps: [],
    };
  }

  return {
    recommend: "browser", localSupported: p.os === "linux",
    title: "Use the in-browser engine",
    body: gpuBrowser + (p.os === "linux"
      ? " On Linux you can also run the local engine by hand: <code>pip install audio-separator[gpu] -r requirements.txt</code>, then <code>python server.py</code> in the unzipped folder."
      : ""),
    steps: p.os === "linux" ? [`<a href="${zip}" download>Download the local engine</a>.`] : [],
  };
}

function browserTip(p) {
  if (p.browser === "safari" && p.browserVersion < 26) return "Update to Safari 26 or newer (macOS/iOS 26) so the AI can use your GPU; until then it runs on the CPU, which is much slower.";
  if (p.browser === "firefox") return "Firefox can't give this page GPU access yet on every system, so the AI may run on the CPU (much slower). Chrome or Edge is faster here.";
  return "This browser can't give the page GPU access (WebGPU), so the AI runs on the CPU, which is much slower. Chrome, Edge or Safari 26+ are faster.";
}
