import type { ReactNode } from 'react';

function SwordSvg({ idSuffix }: { idSuffix: string }) {
  const bladeId = `qq-blade-${idSuffix}`;
  const goldId = `qq-gold-${idSuffix}`;
  return (
    <svg
      className="auth-sword__svg"
      viewBox="0 0 64 220"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={bladeId} x1="22" y1="0" x2="42" y2="155" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#ffffff" />
          <stop offset="40%" stopColor="#e6e1d9" />
          <stop offset="75%" stopColor="#b5afa6" />
          <stop offset="100%" stopColor="#f5efe6" />
        </linearGradient>
        <linearGradient id={goldId} x1="8" y1="145" x2="56" y2="215" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#fff0b8" />
          <stop offset="50%" stopColor="#e1a948" />
          <stop offset="100%" stopColor="#9c681c" />
        </linearGradient>
      </defs>
      {/* Tapered blade */}
      <path
        d="M32 6 L40 30 L38 152 L26 152 L24 30 Z"
        fill={`url(#${bladeId})`}
        stroke="#5a4e44"
        strokeWidth="1.2"
      />
      {/* Central fuller line */}
      <line x1="32" y1="26" x2="32" y2="144" stroke="#7d7267" strokeWidth="1.5" strokeLinecap="round" />
      {/* Ornate gold crossguard */}
      <path
        d="M10 151 C18 145, 25 147, 32 147 C39 147, 46 145, 54 151 C49 158, 41 159, 32 158 C23 159, 15 158, 10 151 Z"
        fill={`url(#${goldId})`}
        stroke="#5a3624"
        strokeWidth="1.2"
      />
      {/* Lacquer-red cord-wrapped grip */}
      <rect x="27.5" y="158" width="9" height="38" rx="3" fill="#8b2626" stroke="#4a1616" strokeWidth="1.1" />
      <path
        d="M27.5 164 L36.5 168 M27.5 171 L36.5 175 M27.5 178 L36.5 182 M27.5 185 L36.5 189"
        stroke="#e1a948"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
      {/* Round gold pommel */}
      <circle cx="32" cy="204" r="9.5" fill={`url(#${goldId})`} stroke="#5a3624" strokeWidth="1.3" />
      <circle cx="32" cy="204" r="4.2" fill="#9a3a47" stroke="#fff0b8" strokeWidth="1" />
    </svg>
  );
}

export function AuthEntrance({ children }: { children: ReactNode }) {
  return (
    <main className="auth-shell">
      <div className="auth-stage">
        <div className="auth-hero">
          <div className="auth-emblem" aria-hidden="true">
            <div className="auth-sword auth-sword--left">
              <SwordSvg idSuffix="left" />
            </div>
            <div className="auth-sword auth-sword--right">
              <SwordSvg idSuffix="right" />
            </div>
            <span className="auth-clash-flash" />
            <span className="auth-spark auth-spark--1" />
            <span className="auth-spark auth-spark--2" />
            <span className="auth-spark auth-spark--3" />
            <span className="auth-spark auth-spark--4" />
            <span className="auth-spark auth-spark--5" />
            <span className="auth-spark auth-spark--6" />
            <span className="auth-spark auth-spark--7" />
            <span className="auth-spark auth-spark--8" />
          </div>

          <h1 className="auth-hero-title">
            <span className="auth-hero-title__text">QUILL QUEST</span>
          </h1>
        </div>

        <div className="glass-panel auth-card auth-card--entrance">{children}</div>
      </div>
    </main>
  );
}
