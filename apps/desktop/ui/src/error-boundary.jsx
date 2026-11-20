import React from "react";
import { t } from "./i18n.js";

// Reports a crashed interface to the diagnostic log and shows what happened,
// instead of leaving an empty window. Reloading restores the project from its
// recovery copy.
export default class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    window.roughcut?.reportError?.({ kind: "crash", message: error?.message ?? String(error), stack: error?.stack, componentStack: info?.componentStack })?.catch?.(() => {});
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return <main className="app-shell boot-shell">
      <section className="crash-screen" role="alert">
        <p className="eyebrow">{t("crashEyebrow")}</p>
        <h1>{t("crashTitle")}</h1>
        <p>{t("crashBody")}</p>
        <code>{error?.message ?? String(error)}</code>
        <div className="crash-actions">
          <button onClick={() => window.roughcut?.showLogs?.().catch?.(() => {})}>{t("showLog")}</button>
          <button className="primary" onClick={() => window.location.reload()}>{t("crashReload")}</button>
        </div>
      </section>
    </main>;
  }
}
