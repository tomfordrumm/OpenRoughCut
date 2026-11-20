import React, { useCallback, useEffect, useRef, useState } from "react";
import { t } from "./i18n.js";

const DEVICE_KEY = "openroughcut.microphone";
const MIME_TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
const METER_FLOOR_DB = -60;
// Raw microphone signal: the export chain does the cleaning, and browser
// processing (echo cancellation, auto gain) pumps a solo voice.
const constraintsFor = (deviceId) => ({
  audio: {
    ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
    channelCount: { ideal: 1 },
    sampleRate: { ideal: 48000 },
  },
});

const readStoredDevice = () => { try { return window.localStorage.getItem(DEVICE_KEY) ?? ""; } catch { return ""; } };
const storeDevice = (id) => { try { window.localStorage.setItem(DEVICE_KEY, id); } catch {} };
const supportedMimeType = () => MIME_TYPES.find((type) => window.MediaRecorder?.isTypeSupported?.(type)) ?? "";
const clock = (seconds) => {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
};
const toDb = (amplitude) => (amplitude > 0 ? 20 * Math.log10(amplitude) : -Infinity);
const meterPercent = (db) => Math.max(0, Math.min(100, (db - METER_FLOOR_DB) / -METER_FLOOR_DB * 100));

/** Input level of a stream: peak and RMS in dBFS, written straight to the DOM. */
function useLevelMeter(stream, meterRef, { onClip, onZone } = {}) {
  useEffect(() => {
    if (!stream) return undefined;
    const AudioContextClass = window.AudioContext ?? window.webkitAudioContext;
    if (!AudioContextClass) return undefined;
    const context = new AudioContextClass();
    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    const input = context.createMediaStreamSource(stream);
    input.connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    let frame = null;
    let hold = -Infinity;
    let holdUntil = 0;
    let zone = null;
    const draw = (now) => {
      analyser.getFloatTimeDomainData(samples);
      let peak = 0, sum = 0;
      for (const sample of samples) { const value = Math.abs(sample); if (value > peak) peak = value; sum += sample * sample; }
      const peakDb = toDb(peak), rmsDb = toDb(Math.sqrt(sum / samples.length));
      if (peakDb >= hold || now > holdUntil) { hold = peakDb; holdUntil = now + 1200; }
      if (peak >= 0.99) onClip?.();
      const element = meterRef.current;
      if (element) {
        element.style.setProperty("--rms", `${meterPercent(rmsDb)}%`);
        element.style.setProperty("--peak", `${meterPercent(peakDb)}%`);
        element.style.setProperty("--hold", `${meterPercent(hold)}%`);
        const nextZone = hold >= -3 ? "hot" : hold >= -18 ? "good" : hold >= -40 ? "low" : "quiet";
        if (nextZone !== zone) { zone = nextZone; element.dataset.zone = zone; onZone?.(zone); }
        const label = element.querySelector("output");
        if (label) label.textContent = Number.isFinite(hold) ? `${Math.max(METER_FLOOR_DB, hold).toFixed(0)} dB` : "−∞";
      }
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => { cancelAnimationFrame(frame); input.disconnect(); context.close().catch(() => {}); };
  }, [stream, meterRef, onClip, onZone]);
}

/**
 * Record a solo podcast as a series of takes. Each take is streamed to disk by
 * the main process; Finish joins them into one recording and opens it.
 */
export default function Recorder({ onCancel, onFinished, onShowLogs, continueSourceId = null, continueName = null }) {
  const bridge = window.roughcut.recording;
  const [permission, setPermission] = useState("checking");
  const [devices, setDevices] = useState([]);
  const [deviceId, setDeviceId] = useState(readStoredDevice);
  const [stream, setStream] = useState(null);
  const [takes, setTakes] = useState([]);
  const [recordingTake, setRecordingTake] = useState(null);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState(null);
  const [finishing, setFinishing] = useState(false);
  const [clipped, setClipped] = useState(false);
  const [playingTake, setPlayingTake] = useState(null);
  const meterRef = useRef(null);
  const recordingIdRef = useRef(null);
  const mediaRecorderRef = useRef(null);
  const writeChainRef = useRef(Promise.resolve());
  const takeRef = useRef(null);
  const audioRef = useRef(null);
  const writeErrorRef = useRef(null);
  const [zone, setZone] = useState("quiet");
  const markClip = useCallback(() => setClipped(true), []);
  useLevelMeter(stream, meterRef, { onClip: markClip, onZone: setZone });

  const totalSeconds = takes.reduce((sum, take) => sum + take.duration, 0) + (recordingTake ? elapsed : 0);
  const busy = Boolean(recordingTake) || finishing;

  // Permission first: macOS asks once, then the system setting decides.
  useEffect(() => {
    let alive = true;
    bridge.permission().then((result) => { if (alive) setPermission(result.granted ? "granted" : result.status ?? "denied"); })
      .catch((permissionError) => { if (alive) { setPermission("denied"); setError(permissionError.message); } });
    return () => { alive = false; };
  }, [bridge]);

  const refreshDevices = useCallback(async () => {
    const list = (await navigator.mediaDevices.enumerateDevices()).filter((device) => device.kind === "audioinput");
    setDevices(list);
    return list;
  }, []);

  // Open the chosen microphone; reopen when the choice changes.
  useEffect(() => {
    if (permission !== "granted") return undefined;
    let alive = true;
    let opened = null;
    const open = async () => {
      setError(null);
      try {
        try { opened = await navigator.mediaDevices.getUserMedia(constraintsFor(deviceId)); }
        catch (openError) {
          // A remembered microphone that is unplugged falls back to the default.
          if (!deviceId || openError.name !== "OverconstrainedError" && openError.name !== "NotFoundError") throw openError;
          opened = await navigator.mediaDevices.getUserMedia(constraintsFor(""));
        }
        if (!alive) { opened.getTracks().forEach((track) => track.stop()); return; }
        setStream(opened);
        setClipped(false);
        await refreshDevices();
      } catch (openError) {
        if (alive) setError(openError.name === "NotAllowedError" ? t("recMicBlocked") : t("recMicFailed", { error: openError.message }));
      }
    };
    open();
    return () => { alive = false; opened?.getTracks().forEach((track) => track.stop()); setStream(null); };
  }, [permission, deviceId, refreshDevices]);

  useEffect(() => {
    const onChange = () => { refreshDevices().catch(() => {}); };
    navigator.mediaDevices?.addEventListener?.("devicechange", onChange);
    return () => navigator.mediaDevices?.removeEventListener?.("devicechange", onChange);
  }, [refreshDevices]);

  useEffect(() => {
    if (!recordingTake) return undefined;
    const timer = setInterval(() => setElapsed((performance.now() - recordingTake.startedAt) / 1000), 200);
    return () => clearInterval(timer);
  }, [recordingTake]);

  const startTake = async () => {
    if (!stream || busy) return;
    setError(null); setClipped(false);
    audioRef.current?.pause(); setPlayingTake(null);
    try {
      if (!recordingIdRef.current) recordingIdRef.current = (await bridge.start()).recordingId;
      const mimeType = supportedMimeType();
      const { takeId, index } = await bridge.startTake({ recordingId: recordingIdRef.current, mimeType });
      const mediaRecorder = new MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: 192_000 });
      writeChainRef.current = Promise.resolve();
      writeErrorRef.current = null;
      // Chunks are chained as they arrive (before the stop event), so draining
      // the chain after stop writes the whole take in order.
      mediaRecorder.ondataavailable = (event) => {
        if (!event.data?.size) return;
        const data = event.data;
        writeChainRef.current = writeChainRef.current.then(async () => {
          if (writeErrorRef.current) return;
          try { await bridge.append({ takeId, chunk: new Uint8Array(await data.arrayBuffer()) }); }
          catch (appendError) { writeErrorRef.current = appendError; setError(t("recWriteFailed", { error: appendError.message })); }
        });
      };
      mediaRecorderRef.current = mediaRecorder;
      const take = { takeId, index, startedAt: performance.now() };
      takeRef.current = take;
      mediaRecorder.start(1000);
      setElapsed(0);
      setRecordingTake(take);
    } catch (startError) {
      setError(t("recStartFailed", { error: startError.message }));
    }
  };

  const stopTake = async () => {
    const mediaRecorder = mediaRecorderRef.current;
    const take = takeRef.current;
    if (!mediaRecorder || !take) return;
    const duration = (performance.now() - take.startedAt) / 1000;
    mediaRecorderRef.current = null; takeRef.current = null;
    await new Promise((resolve) => { mediaRecorder.onstop = resolve; mediaRecorder.stop(); });
    setRecordingTake(null);
    try {
      await writeChainRef.current;
      if (writeErrorRef.current) throw writeErrorRef.current;
      const stopped = await bridge.stopTake({ takeId: take.takeId });
      if (!stopped.bytes) { await bridge.discardTake({ takeId: take.takeId }); setError(t("recEmptyTake")); return; }
      setTakes((items) => [...items, { id: take.takeId, index: take.index, duration, url: stopped.url, bytes: stopped.bytes }]);
    } catch (stopError) {
      setError(t("recWriteFailed", { error: stopError.message }));
    }
  };

  const toggleRecording = () => (recordingTake ? stopTake() : startTake());

  const deleteTake = async (take) => {
    if (busy) return;
    if (playingTake === take.id) { audioRef.current?.pause(); setPlayingTake(null); }
    try { await bridge.discardTake({ takeId: take.id }); setTakes((items) => items.filter((item) => item.id !== take.id)); }
    catch (deleteError) { setError(deleteError.message); }
  };

  const playTake = (take) => {
    const audio = audioRef.current;
    if (!audio) return;
    if (playingTake === take.id) { audio.pause(); setPlayingTake(null); return; }
    audio.src = take.url;
    audio.play().then(() => setPlayingTake(take.id)).catch(() => setError(t("recPlayFailed")));
  };

  const finish = async () => {
    if (!takes.length || busy) return;
    audioRef.current?.pause(); setPlayingTake(null);
    setFinishing(true); setError(null);
    try {
      const source = await bridge.finish({ recordingId: recordingIdRef.current, takeIds: takes.map((take) => take.id), ...(continueSourceId ? { continueSourceId } : {}) });
      recordingIdRef.current = null;
      onFinished(source);
    } catch (finishError) {
      setError(t("recFinishFailed", { error: finishError.message }));
      setFinishing(false);
    }
  };

  const leave = () => {
    if (busy) return;
    if (recordingIdRef.current) bridge.close({ recordingId: recordingIdRef.current }).catch(() => {});
    onCancel();
  };

  // Space starts and stops a take, like a transport.
  useEffect(() => {
    const onKey = (event) => {
      const tag = document.activeElement?.tagName;
      if (event.code === "Space" && ["INPUT", "SELECT", "TEXTAREA"].includes(tag)) return;
      if (event.code === "Space" && !event.repeat && !finishing) {
        event.preventDefault(); event.stopPropagation();
        if (tag === "BUTTON") document.activeElement.blur(); // no second toggle from the focused button
        toggleRecording();
      }
      else if (event.key === "Escape" && !busy) leave();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  // Leaving mid-take keeps what was recorded: stop the take and its writer.
  useEffect(() => () => {
    const mediaRecorder = mediaRecorderRef.current;
    const take = takeRef.current;
    if (mediaRecorder && take && mediaRecorder.state !== "inactive") {
      mediaRecorder.onstop = () => writeChainRef.current.finally(() => bridge.stopTake({ takeId: take.takeId }).catch(() => {}));
      mediaRecorder.stop();
    }
  }, [bridge]);

  const chooseDevice = (id) => { storeDevice(id); setDeviceId(id); };
  const zoneHint = { hot: t("recLevelHot"), good: t("recLevelGood"), low: t("recLevelLow"), quiet: t("recLevelQuiet") };

  const shell = continueSourceId ? "recorder recorder-overlay" : "recorder";
  if (permission === "checking") return <section className={shell}><div className="recorder-card"><span className="spinner large"/></div></section>;
  if (permission !== "granted") return <section className={shell}><div className="recorder-card recorder-blocked">
    <p className="eyebrow">{t("recEyebrow")}</p>
    <h1>{t("recBlockedTitle")}</h1>
    <p>{t("recBlockedBody")}</p>
    {error && <div className="recorder-error" role="alert">{error}</div>}
    <div className="recorder-actions"><button className="secondary" onClick={onCancel}>{t("back")}</button><button className="primary" onClick={() => bridge.openSettings()}>{t("recOpenSettings")}</button></div>
  </div></section>;

  return <section className={shell} role={continueSourceId ? "dialog" : undefined} aria-modal={continueSourceId ? "true" : undefined}>
    <div className="recorder-card">
      <header className="recorder-head">
        <div><p className="eyebrow">{continueSourceId ? t("recContinueEyebrow") : t("recEyebrow")}</p><h1>{continueSourceId ? t("recContinueTitle") : t("recTitle")}</h1>{continueName && <small className="recorder-continue">{t("recContinueHint", { name: continueName })}</small>}</div>
        <button className="recorder-close" onClick={leave} disabled={busy} aria-label={t("back")}>×</button>
      </header>

      <label className="recorder-device"><span>{t("recMicrophone")}</span>
        <select value={stream ? (stream.getAudioTracks()[0]?.getSettings().deviceId ?? deviceId) : deviceId} onChange={(event) => chooseDevice(event.target.value)} disabled={busy}>
          {devices.length === 0 && <option value="">{t("recDefaultMic")}</option>}
          {devices.map((device, i) => <option key={device.deviceId || i} value={device.deviceId}>{device.label || t("recMicNumber", { n: i + 1 })}</option>)}
        </select>
      </label>

      <div className="level-meter" ref={meterRef} data-zone="quiet" aria-label={t("recLevel")}>
        <div className="level-track"><i className="level-rms"/><i className="level-peak"/><i className="level-hold"/><span className="level-target" title={t("recLevelTarget")}/></div>
        <div className="level-scale"><span>−60</span><span>−40</span><span>−18</span><span>−6</span><span>0 dB</span><output>−∞</output></div>
        <small className={`level-hint ${clipped ? "hot" : zone}`}>{clipped ? t("recClipped") : zoneHint[zone]}</small>
      </div>

      <div className="recorder-transport">
        <button className={`record-button ${recordingTake ? "recording" : ""}`} onClick={toggleRecording} disabled={!stream || finishing} aria-pressed={Boolean(recordingTake)} aria-label={recordingTake ? t("recStop") : t("recStart")}>
          <i aria-hidden="true"/>
        </button>
        <div className="recorder-clock">
          <strong>{clock(recordingTake ? elapsed : 0)}</strong>
          <span>{recordingTake ? t("recRecordingTake", { n: recordingTake.index }) : takes.length ? t("recNextTake") : t("recPressToStart")}</span>
        </div>
        <div className="recorder-total"><span>{t("recTotal")}</span><strong>{clock(totalSeconds)}</strong></div>
      </div>

      <ol className="take-list" aria-label={t("recTakes")}>
        {takes.length === 0 && !recordingTake && <li className="take-empty">{t("recNoTakes")}</li>}
        {takes.map((take) => <li key={take.id} className={playingTake === take.id ? "playing" : ""}>
          <span className="take-index">{String(take.index).padStart(2, "0")}</span>
          <span className="take-name">{t("recTake", { n: take.index })}</span>
          <output>{clock(take.duration)}</output>
          <button onClick={() => playTake(take)} disabled={busy} aria-label={playingTake === take.id ? t("pause") : t("play")}>{playingTake === take.id ? "Ⅱ" : "▶"}</button>
          <button className="take-delete" onClick={() => deleteTake(take)} disabled={busy}>{t("delete")}</button>
        </li>)}
        {recordingTake && <li className="take-live"><span className="take-index">{String(recordingTake.index).padStart(2, "0")}</span><span className="take-name"><i className="rec-dot" aria-hidden="true"/>{t("recTake", { n: recordingTake.index })}</span><output>{clock(elapsed)}</output></li>}
      </ol>
      <audio ref={audioRef} onEnded={() => setPlayingTake(null)} hidden/>

      {error && <div className="recorder-error" role="alert"><span>{error}</span><button onClick={onShowLogs}>{t("showLog")}</button></div>}

      <footer className="recorder-footer">
        <small>{t("recFooter")}</small>
        <button className="primary" onClick={finish} disabled={!takes.length || busy}>{finishing ? <><span className="spinner"/> {t("recJoining")}</> : continueSourceId ? t("recContinueFinish", { count: takes.length }) : t("recFinish", { count: takes.length })}</button>
      </footer>
    </div>
  </section>;
}
