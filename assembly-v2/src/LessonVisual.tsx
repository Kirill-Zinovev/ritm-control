import { useEffect, useId, useRef, useState, type CSSProperties } from "react";
import { ArrowLeft, ArrowRight, Maximize2, Minimize2, Pause, Play } from "lucide-react";
import screens from "./lessonScreens.json";
import "./lessonVisual.css";

const imageUrls = import.meta.glob<string>("./assets/lesson-screens/*.webp", {
  eager: true,
  query: "?url",
  import: "default",
});

export type LessonScreenId = keyof typeof screens;

export type LessonClip = {
  title: string;
  frames: { screen: LessonScreenId; caption: string }[];
};

export function LessonVideo({ clip }: { clip: LessonClip }) {
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const current = clip.frames[index];
  const last = index === clip.frames.length - 1;
  useEffect(() => {
    if (!playing) return;
    const timer = window.setTimeout(() => {
      if (last) setPlaying(false);
      else setIndex(previous => previous + 1);
    }, 6500);
    return () => window.clearTimeout(timer);
  }, [playing, last, index]);
  return (
    <section className="lesson-walkthrough" aria-label={clip.title}>
      <LessonVisual key={current.screen} id={current.screen} description={current.caption} />
      <div className="lesson-walkthrough-caption" aria-live={playing ? 'off' : 'polite'}>{current.caption}</div>
      <div className="lesson-walkthrough-controls">
        <button type="button" onClick={() => { setPlaying(false); setIndex(i => i - 1); }} disabled={!index} aria-label="Предыдущий кадр"><ArrowLeft size={17}/></button>
        <button type="button" className="lesson-walkthrough-play" onClick={() => { if (!playing && last) setIndex(0); setPlaying(value => !value); }}>
          {playing ? <Pause size={17}/> : <Play size={17}/>}{playing ? 'Пауза' : last ? 'Сначала' : 'Смотреть'}
        </button>
        <progress value={index+1} max={clip.frames.length} aria-label="Кадр демонстрации"/>
        <span>{index+1} / {clip.frames.length}</span>
        <button type="button" onClick={() => { setPlaying(false); setIndex(i => i + 1); }} disabled={last} aria-label="Следующий кадр"><ArrowRight size={17}/></button>
      </div>
    </section>
  );
}

export function LessonVisual({
  id,
  description,
}: {
  id: LessonScreenId;
  description: string;
}) {
  const [zoom, setZoom] = useState(false);
  const [highlight, setHighlight] = useState<number | null>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const viewportId = useId();
  const screenshot = screens[id];

  function toggleZoom() {
    if (zoom && viewport.current) viewport.current.scrollLeft = 0;
    setZoom(!zoom);
  }

  return (
    <figure className="lesson-visual">
      <figcaption className="lesson-visual-heading">
        <span>Рабочий экран · учебные данные</span>
        <button
          className="lesson-visual-zoom"
          type="button"
          aria-expanded={zoom}
          aria-controls={viewportId}
          onClick={toggleZoom}
        >
          {zoom ? (
            <Minimize2 size={16} aria-hidden="true" />
          ) : (
            <Maximize2 size={16} aria-hidden="true" />
          )}
          {zoom ? "Вернуть масштаб" : "Увеличить"}
        </button>
      </figcaption>
      <div
        className="lesson-visual-viewport"
        data-zoom={zoom}
        id={viewportId}
        ref={viewport}
        role={zoom ? "region" : undefined}
        tabIndex={zoom ? 0 : undefined}
        aria-label={
          zoom ? "Снимок в полном размере. Можно прокрутить." : undefined
        }
      >
        <div
          className="lesson-visual-image"
          style={
            {
              "--shot-width": screenshot.width + "px",
              "--shot-ratio": screenshot.width / screenshot.height,
            } as CSSProperties
          }
        >
          <img
            src={imageUrls["./assets/lesson-screens/" + id + ".webp"]}
            width={screenshot.width}
            height={screenshot.height}
            alt={description}
            decoding="async"
          />
          {screenshot.markers.map((point, index) => (
            <span
              className="lesson-visual-marker"
              data-highlighted={highlight === index}
              key={point.label}
              aria-hidden="true"
              style={{
                left: point.x + "%",
                top: point.y + "%",
                width: point.w + "%",
                height: point.h + "%",
              }}
            >
              <span>{index + 1}</span>
            </span>
          ))}
        </div>
      </div>
      <ol className="lesson-visual-legend" aria-label="Отметки на снимке">
        {screenshot.markers.map((point, index) => (
          <li key={point.label}>
            <button type="button" aria-pressed={highlight === index} onClick={() => setHighlight(value => value === index ? null : index)}>
              <span aria-hidden="true">{index + 1}</span>{point.label}
            </button>
          </li>
        ))}
      </ol>
    </figure>
  );
}
