import { docHref, type Resource } from "../api";
import { BookIcon, OpenIcon } from "../ui/icons";

// Apart from Markdown.tsx so the board's plan can show a task's links and minutes without loading markdown and
// KaTeX, which come with the Tutor page's code.

export function resourceHref(r: Resource): string | null {
  return r.doc_id !== null ? docHref(r.doc_id, r.pages) : r.url;
}

/** Links to what helps: library documents (at their pages) and web pages. */
export function Resources({ resources }: { resources: Resource[] }) {
  if (!resources.length) return null;
  return (
    <ul className="resources">
      {resources.map((r, i) => {
        const href = resourceHref(r);
        const label = r.pages ? `${r.title}, p. ${r.pages}` : r.title;
        return (
          <li key={i}>
            {r.doc_id !== null ? <BookIcon /> : <OpenIcon />}
            {href ? (
              <a href={href} target="_blank" rel="noreferrer">
                {label}
              </a>
            ) : (
              <span>{label}</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** "50 min", "2 h", "1 h 30 min". */
export function duration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  return h ? `${h} h${m ? ` ${m} min` : ""}` : `${m} min`;
}
