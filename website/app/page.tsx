const githubUrl = "https://github.com/tomfordrumm/OpenRoughCut";
const macVersion = "0.2.0";
const windowsVersion = "0.2.0";
const macRelease = `${githubUrl}/releases/tag/v${macVersion}`;
const windowsRelease = `${githubUrl}/releases/tag/v${windowsVersion}`;

const downloads = [
  { platform: "macOS", name: "Apple Silicon", version: macVersion, file: "mac-arm64.dmg", detail: "Macs with an Apple chip", format: "DMG", tone: "lavender" },
  { platform: "macOS", name: "Intel", version: macVersion, file: "mac-x64.dmg", detail: "Macs with an Intel processor", format: "DMG", tone: "peach" },
  { platform: "Windows", name: "Windows x64", version: windowsVersion, file: "win-x64.exe", detail: "64-bit Windows PCs", format: "EXE", tone: "blue",
    warning: "The installer is unsigned. Windows may show a warning or block it from running." },
];

const formats = [
  { editor: "Final Cut Pro", extension: ".fcpxml" },
  { editor: "Adobe Premiere Pro", extension: ".xml" },
  { editor: "DaVinci Resolve", extension: ".otio" },
];

const waveform = [
  8, 16, 35, 51, 72, 49, 65, 47, 61, 32, 44, 52, 30, 14, 8, 7, 5, 11,
  6, 8, 5, 8, 9, 22, 42, 58, 77, 65, 43, 69, 82, 44, 54, 33, 62, 56, 38,
  29, 50, 35, 21, 9, 7, 13, 8, 6, 9, 4, 11, 8, 27, 50, 64, 84, 52, 62,
  34, 53, 74, 45, 28, 47, 62, 45, 32, 46, 29, 19, 11, 7, 13, 5,
];

function EditingPreview() {
  return (
    <figure className="editing-preview" aria-label="Illustration of the OpenRoughCut timeline highlighting two pauses">
      <div className="editor-top" aria-hidden="true">
        <span className="window-controls"><i /><i /><i /></span>
        <span>Coastal walk.mov</span>
        <span className="editor-time">00:00:24</span>
      </div>
      <div className="editor-body" aria-hidden="true">
        <div className="clip-picture" />
        <div className="clip-timeline">
          <div className="timeline-title"><span>Source timeline</span><span>Edited preview</span></div>
          <div className="timeline-ruler"><span>00:00</span><span>00:08</span><span>00:16</span><span>00:24</span></div>
          <div className="track">
            <div className="waveform">
              {waveform.map((height, index) => <i key={index} style={{ height: `${height}%` }} />)}
            </div>
            <div className="pause pause-first" />
            <div className="pause pause-second" />
            <div className="playhead" />
          </div>
          <div className="timeline-legend"><i /> Suggested cuts</div>
        </div>
      </div>
    </figure>
  );
}

export default function Home() {
  return (
    <>
      <a className="skip-link" href="#content">Skip to content</a>
      <header className="masthead" id="top">
        <nav className="nav shell" aria-label="Main navigation">
          <a className="brand" href="#top">
            {/* eslint-disable-next-line @next/next/no-img-element -- Static, pre-sized WebP logo. */}
            <img src="/assets/openroughcut-icon.webp" alt="" width="36" height="36" />
            OpenRoughCut
          </a>
          <div className="nav-links">
            <a href="#features">How it works</a>
            <a href="#download">Download</a>
            <a href={githubUrl}>GitHub</a>
          </div>
          <a className="nav-release" href={macRelease}>macOS v{macVersion}</a>
        </nav>

        <div className="hero shell" id="content" tabIndex={-1}>
          <h1>Cut the silence.<br /><span>Keep the story.</span></h1>
          <p>Find long pauses, false starts, and repeated takes. Export an editable rough cut to the video editor you already use.</p>
          <div className="hero-actions">
            <a className="button button-paper" href="#download">Download OpenRoughCut</a>
            <a className="button button-ghost" href={macRelease}>What’s new in v{macVersion}</a>
          </div>
          <EditingPreview />
        </div>
      </header>

      <main>
        <section className="workflow shell" id="features" aria-labelledby="workflow-title">
          <div className="workflow-intro">
            <h2 id="workflow-title">Less trimming.<br />More deciding.</h2>
            <p>Open a recording and let OpenRoughCut find the pauses. Review the suggestions and hear how the joins sound before you export.</p>
          </div>

          <div className="workflow-details">
            <div className="workflow-row">
              <h3>Find pauses and retakes</h3>
              <p>Set the silence threshold and how much of each pause to keep. Local Whisper transcription can also flag false starts and repeated takes.</p>
            </div>
            <div className="workflow-row">
              <h3>Review the rough cut</h3>
              <p>Play through the proposed edits, restore a range, or mark a cut yourself. Your recordings stay on your computer.</p>
            </div>
            <div className="workflow-row">
              <h3>Finish in your editor</h3>
              <p>Export an editable timeline that points to your original media, or render the rough cut as an MP4.</p>
              <ul className="formats" aria-label="Supported timeline formats">
                {formats.map(({ editor, extension }) => (
                  <li key={editor}><span>{editor}</span><code>{extension}</code></li>
                ))}
              </ul>
            </div>
          </div>
        </section>

        <section className="download-section" id="download" aria-labelledby="download-title">
          <div className="shell">
            <div className="download-heading">
              <h2 id="download-title">Download OpenRoughCut</h2>
              <p>Choose the installer for your computer. First-run setup downloads the editing tools and your choice of local Whisper model.</p>
            </div>
            <ul className="download-grid">
              {downloads.map(({ platform, name, version, file, detail, format, tone, warning }) => (
                <li className={`download-card download-${tone}`} key={file}>
                  <div className="download-meta"><span>{platform}</span><span className="version">{`v${version}`}</span></div>
                  <h3>{name}</h3>
                  <p>{detail}{warning && <span className="download-warning">{warning}</span>}</p>
                  <a className="button button-ink" href={`${githubUrl}/releases/download/v${version}/OpenRoughCut-${version}-${file}`}
                    aria-label={`Download ${format} for ${name} v${version}`}>
                    Download {format}
                  </a>
                </li>
              ))}
            </ul>
            <div className="download-notes">
              <div>
                <p>The v{macVersion} Mac installers are Developer ID signed and notarized by Apple.</p>
                <a href={macRelease}>macOS v{macVersion} release</a>
                <a href={`${githubUrl}/releases/download/v${macVersion}/SHA256SUMS.txt`}>macOS checksums</a>
              </div>
              <div>
                <a href={`${windowsRelease}#windows-x64-download`}>Windows v{windowsVersion} release</a>
                <a href={`${githubUrl}/releases/download/v${windowsVersion}/SHA256SUMS-win-x64.txt`}>Windows checksum</a>
              </div>
            </div>
          </div>
        </section>

        <section className="community shell" id="open-source" aria-labelledby="community-title">
          <div>
            <h2 id="community-title">Open code.</h2>
            <p>See how a cut is made, report an issue, or contribute to OpenRoughCut on GitHub.</p>
          </div>
          <div className="community-links">
            <a className="button button-ink" href={githubUrl}>View the source</a>
            <a className="button button-outline" href={`${githubUrl}/issues/new`}>Report an issue</a>
          </div>
        </section>
      </main>

      <footer className="footer">
        <div className="shell footer-inner">
          <a className="brand" href="#top">
            {/* eslint-disable-next-line @next/next/no-img-element -- Static, pre-sized WebP logo. */}
            <img src="/assets/openroughcut-icon.webp" alt="" width="28" height="28" />
            OpenRoughCut
          </a>
          <div className="footer-links">
            <a href={`${githubUrl}#readme`}>Documentation</a>
            <a href={`${githubUrl}/releases`}>All releases</a>
          </div>
        </div>
      </footer>
    </>
  );
}
