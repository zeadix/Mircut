import {
  FilmSlate,
  FolderOpen,
  Images,
  ClockCounterClockwise,
} from "@phosphor-icons/react";
export type ProjectLinks = {
  recent: string[];
  openProject: () => void;
  openRecent: (path: string) => void;
};

export default function StoryHome({
  recent,
  openProject,
  openRecent,
  choose,
  reuse,
  count,
  imported,
  busy,

}: ProjectLinks & {
  choose: () => void;
  reuse: () => void;
  count: number;
  imported: number;
  busy: boolean;

}) {
  return (
    <main className="story-home">
      <div className="home-inner">
        <div className="home-start">
          <div className="home-copy">
            <h1>从第一段画面开始</h1>
            <p>
              {imported
                ? `素材库已有 ${imported} 项，时间轴还是空的。`
                : "选择视频和照片，按顺序加入时间轴。"}
              <br />
              {imported
                ? "选中素材，按回车加入时间轴。"
                : "直接拖动镜头边缘修剪，或试试 AI 剪辑。"}
            </p>
            <div className="home-actions">
              <button className="btn primary" disabled={busy} onClick={choose}>
                <Images size={16} />
                {busy ? "正在导入…" : "选择照片和视频"}
              </button>
              <button className="btn" disabled={busy} onClick={openProject}>
                <FolderOpen size={16} />
                打开工程
              </button>
            </div>
            {count > 0 && (
              <button
                className="btn home-reuse"
                disabled={busy}
                onClick={reuse}
              >
                使用素材库中的 {count} 个镜头
              </button>
            )}

          </div>
          <div className="home-film" aria-hidden="true">
            <div className="home-still" />
            <div className="home-strip">
              <i />
              <i />
              <i />
            </div>
          </div>
        </div>
        {recent.length > 0 && (
          <section className="home-recent">
            <h2>
              <ClockCounterClockwise size={17} />
              最近打开
            </h2>
            {recent.slice(0, 2).map((path) => (
              <button
                key={path}
                className="btn"
                title={path}
                disabled={busy}
                onClick={() => openRecent(path)}
              >
                <FilmSlate size={16} />
                <strong>
                  {path
                    .split(/[\\/]/)
                    .pop()
                    ?.replace(/\.json$/i, "")}
                </strong>
                <span>{path}</span>
              </button>
            ))}
          </section>
        )}
      </div>
    </main>
  );
}
