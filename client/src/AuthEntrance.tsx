import type { ReactNode } from 'react';

export function AuthEntrance({ children }: { children: ReactNode }) {
  return (
    <main className="auth-shell">
      <div className="auth-stage">
        <div className="auth-hero">
          <div className="auth-hero__row">
            <h1 className="auth-hero-title">
              <span className="auth-hero-title__text">QUILL QUEST</span>
            </h1>
            <img
              className="auth-quill"
              src="/images/quill.png"
              width={292}
              height={360}
              alt=""
              aria-hidden="true"
            />
          </div>
        </div>
        <div className="auth-scroll auth-card--entrance">
          <img
            className="auth-scroll__top"
            src="/images/login-scroll-top.png"
            width={639}
            height={185}
            alt=""
            aria-hidden="true"
          />
          <div className="auth-scroll__body auth-card">{children}</div>
          <img
            className="auth-scroll__bottom"
            src="/images/login-scroll-bottom.png"
            width={639}
            height={177}
            alt=""
            aria-hidden="true"
          />
        </div>
      </div>
    </main>
  );
}