import { useCallback, useEffect, useRef, useState } from "react";
import { prepareReturnScanner, scanReturnFrame } from "./returns-ocr.js";

const frameInterval = 180;
const frameWait = 2200;
const emptyGuideTime = 750;
const emptyGuideFrames = 3;

function captureGuide(video, guide, canvas, expandedHeight = 0) {
  if (!video || !guide || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return false;
  const screen = video.getBoundingClientRect();
  const box = guide.getBoundingClientRect();
  if (!screen.width || !screen.height || !box.width || !box.height) return false;
  const cropHeight = expandedHeight ? screen.height * expandedHeight : box.height;
  const boxTop = box.top - screen.top + (box.height - cropHeight) / 2;
  const top = Math.min(Math.max(0, boxTop), screen.height - cropHeight);
  const left = expandedHeight ? 0 : box.left - screen.left;
  const scale = Math.max(screen.width / video.videoWidth, screen.height / video.videoHeight);
  const x = (left + (video.videoWidth * scale - screen.width) / 2) / scale;
  const y = (top + (video.videoHeight * scale - screen.height) / 2) / scale;
  const width = (expandedHeight ? screen.width : box.width) / scale;
  const height = cropHeight / scale;
  const pixelWidth = Math.max(1, Math.round(width));
  const pixelHeight = Math.max(1, Math.round(height));
  if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
  if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
  const context = canvas.getContext("2d");
  if (!context) return false;
  try {
    context.drawImage(video, x, y, width, height, 0, 0, pixelWidth, pixelHeight);
  } catch (error) {
    if (error.name === "InvalidStateError") return false;
    throw error;
  }
  return true;
}

export default function useReturnScanner({ enabled, onMark, onError }) {
  const videoRef = useRef(null);
  const guideRef = useRef(null);
  const activeStream = useRef(null);
  const processing = useRef(null);
  const session = useRef(0);
  const opening = useRef(false);
  const cameraBlocked = useRef(false);
  const previous = useRef(null);
  const [stream, setStream] = useState(null);
  const [phase, setPhase] = useState("idle");

  const stop = useCallback(() => {
    session.current += 1;
    opening.current = false;
    activeStream.current?.getTracks().forEach(track => track.stop());
    activeStream.current = null;
    previous.current = null;
    setStream(null);
    setPhase("idle");
    return processing.current;
  }, []);

  function readFrame() {
    const video = videoRef.current;
    const frame = document.createElement("canvas");
    if (captureGuide(video, guideRef.current, frame, 0.46)) return frame;
    video?.play().catch(() => {});
    return null;
  }

  async function start() {
    if (opening.current || activeStream.current) return;
    if (cameraBlocked.current || !navigator.mediaDevices?.getUserMedia) return "native";
    opening.current = true;
    const request = ++session.current;
    setPhase("opening");
    prepareReturnScanner().catch(() => {});
    try {
      const media = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } },
      });
      if (request !== session.current) {
        media.getTracks().forEach(track => track.stop());
        return;
      }
      activeStream.current = media;
      setStream(media);
      setPhase("loading");
      const track = media.getVideoTracks()[0];
      Promise.resolve().then(() => {
        if (track?.getCapabilities?.().focusMode?.includes("continuous")) {
          return track.applyConstraints({ advanced: [{ focusMode: "continuous" }] });
        }
      }).catch(() => {});
    } catch (error) {
      if (request !== session.current) return;
      cameraBlocked.current = ["NotAllowedError", "NotFoundError", "NotSupportedError", "SecurityError"].includes(error.name);
      setPhase("idle");
      return "unavailable";
    } finally {
      if (request === session.current) opening.current = false;
    }
  }

  useEffect(() => {
    const release = () => { if (document.hidden) stop(); };
    document.addEventListener("visibilitychange", release);
    window.addEventListener("pagehide", stop);
    return () => {
      document.removeEventListener("visibilitychange", release);
      window.removeEventListener("pagehide", stop);
      session.current += 1;
      activeStream.current?.getTracks().forEach(track => track.stop());
      activeStream.current = null;
    };
  }, [stop]);

  useEffect(() => {
    const video = videoRef.current;
    if (!enabled || !stream || !video) return undefined;
    const frame = document.createElement("canvas");
    const currentSession = session.current;
    let active = true;
    let timer;
    let misses = 0;
    let frameDeadline = 0;
    let emptySince = 0;
    let emptyFrames = 0;
    video.srcObject = stream;
    setPhase("loading");
    video.play().catch(() => {});

    function isCurrent() {
      return active && currentSession === session.current;
    }

    function fail() {
      if (!isCurrent()) return;
      stop();
      onError("Не удалось запустить распознавание. Откройте сканер снова или выберите фото.");
    }

    function schedule() {
      if (isCurrent()) timer = setTimeout(scan, frameInterval);
    }

    async function scan() {
      if (!isCurrent()) return;
      try {
        const wide = misses % 4 === 3;
        if (!captureGuide(video, guideRef.current, frame, wide ? 0.64 : 0)) {
          if (Date.now() >= frameDeadline) setPhase("waitingFrame");
          schedule();
          return;
        }
        frameDeadline = Date.now() + frameWait;
        if (processing.current) {
          schedule();
          return;
        }
        if (!misses && !previous.current) setPhase("scanning");
        let observation;
        const reading = scanReturnFrame(frame, { wide, onObservation: result => { observation = result; } });
        processing.current = reading;
        let mark;
        try {
          mark = await reading;
        } finally {
          processing.current = null;
        }
        if (!isCurrent()) return;
        if (!mark?.article) {
          misses += 1;
          if (observation?.status === "unreadable") {
            emptySince ||= performance.now();
            emptyFrames += 1;
            if (emptyFrames >= emptyGuideFrames && performance.now() - emptySince >= emptyGuideTime) {
              previous.current = null;
            }
          } else {
            emptySince = 0;
            emptyFrames = 0;
          }
          const phase = {
            ambiguous: "ambiguous",
            uncertain: "uncertain",
          }[observation?.status] || (misses >= 3 ? "adjust" : "scanning");
          setPhase(previous.current ? "next" : phase);
          schedule();
          return;
        }
        misses = 0;
        emptySince = 0;
        emptyFrames = 0;
        // The same printed article can fluctuate between having a readable sheet count and none.
        const label = mark.article;
        if (previous.current === label) {
          setPhase("next");
          schedule();
          return;
        }
        previous.current = label;
        setPhase("next");
        try {
          await onMark(mark, frame);
        } catch {
          if (isCurrent()) onError("Не удалось передать артикул на компьютер. Проверьте подключение.");
        }
        schedule();
      } catch {
        fail();
      }
    }

    prepareReturnScanner()
      .then(() => {
        if (!isCurrent()) return;
        frameDeadline = Date.now() + frameWait;
        scan();
      })
      .catch(fail);

    return () => {
      active = false;
      clearTimeout(timer);
      video.srcObject = null;
    };
  }, [enabled, onError, onMark, stop, stream]);

  return {
    videoRef, guideRef, phase, streaming: Boolean(stream), start, stop, readFrame,
    retryCurrentMark: () => { previous.current = null; },
  };
}
