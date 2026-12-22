import { useId } from "react";

export function LiveBox({ qty, sealed = false }: { qty: number; sealed?: boolean }) {
  const id = useId();
  const paint = (key: string) => "url(#" + id + key + ")";
  const layers = qty ? Math.min(7, 1 + Math.floor(Math.log2(qty))) : 0;
  return (
    <svg viewBox="0 0 270 198" className="rv-parcel" aria-hidden="true">
      <defs>
        {[
          ["front", "#f6cf93", "#c48b4e"],
          ["side", "#c48b4e", "#885126"],
          ["rim", "#ffdea4", "#d49b58"],
          ["tape", "#3683ff", "#073aba"],
          ["inside", "#683818", "#ae7237"],
        ].map(([key, a, b]) => (
          <linearGradient key={key} id={id + key} x2="0.35" y2="1">
            <stop stopColor={a} />
            <stop offset="1" stopColor={b} />
          </linearGradient>
        ))}
        <pattern id={id + "grain"} width="4" height="6" patternUnits="userSpaceOnUse">
          <path d="M1 0v6" stroke="#632d09" strokeOpacity=".07" />
        </pattern>
      </defs>
      <path d="M48 64L137 32 224 59 132 95Z" fill={paint("inside")} />
      <path d="M137 32L132 95 224 59Z" fill="#75431f" />
      {!sealed && (
        <>
          <path d="M48 64L24 36 109 8 137 32Z" fill={paint("rim")} stroke="#ffdfa1" />
          <path d="M137 32L164 7 249 32 224 59Z" fill={paint("front")} stroke="#f8d699" />
          {Array.from({ length: layers }, (_, i) => (
            <g key={i} transform={"translate(0 " + (19 - i * 5) + ")"}>
              <path d="M62 59L138 35 210 56 132 85Z" fill={i % 2 ? "#78abff" : "#fffdfa"} stroke="#adc6ed" />
              <path d="M89 57l45-14 40 12-45 16z" fill={i % 2 ? "#fff" : "#1c63f5"} />
            </g>
          ))}
        </>
      )}
      <path d="M48 64L132 95V186L51 150Z" fill={paint("front")} />
      <path d="M132 95L224 59 220 146 132 186Z" fill={paint("side")} />
      <path d="M48 64L132 95 224 59 220 146 132 186 51 150Z" fill={paint("grain")} />
      <g transform="matrix(1 .42 0 1 50 75)">
        <path d="M0 24h82v24H0z" fill={paint("tape")} />
        <text x="15" y="42" fontSize="18" fontWeight="900" fill="white">
          RITM
        </text>
      </g>
      <g transform="matrix(1 -.42 0 1 147 115)">
        <rect width="57" height="39" rx="3" fill="#fffdf3" />
        {[4, 7, 9, 13, 16, 20, 22, 25, 29, 33, 35, 39, 42, 45, 49, 52].map((x) => (
          <path key={x} d={"M" + x + " 5v18"} stroke="#192448" strokeWidth={x % 3 === 0 ? 2 : 1} />
        ))}
        <path d="M5 28h23m-23 4h35" stroke="#75829c" strokeWidth="2" />
      </g>
      {sealed ? (
        <g className="rv-seal">
          <path d="M48 64L137 32 224 59 132 95Z" fill={paint("rim")} />
          <path d="M78 53L103 44 192 72 191 96 165 107 166 82Z" fill={paint("tape")} />
        </g>
      ) : (
        <>
          <path d="M48 64L132 95 107 121 19 86Z" fill={paint("rim")} stroke="#ffe6b7" />
          <path d="M132 95L224 59 251 80 159 120Z" fill={paint("front")} stroke="#ffe6b7" />
        </>
      )}
    </svg>
  );
}

let speaker: AudioContext | undefined;
export function enableSound() {
  try {
    speaker ??= new AudioContext();
    void speaker.resume().catch(() => {});
  } catch {
    /* Audio is optional on warehouse devices. */
  }
}
export function signal(success: boolean) {
  const ctx = speaker;
  if (!ctx || ctx.state !== "running") return;
  (success ? [659, 988] : [330, 220]).forEach((hz, i) => {
    const at = ctx.currentTime + i * 0.095;
    const gain = ctx.createGain(),
      tone = ctx.createOscillator();
    tone.frequency.value = hz;
    gain.gain.setValueAtTime(0.001, at);
    gain.gain.exponentialRampToValueAtTime(0.08, at + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.001, at + 0.16);
    tone.connect(gain).connect(ctx.destination);
    tone.start(at);
    tone.stop(at + 0.17);
  });
}
