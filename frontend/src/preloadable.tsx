import { Component, Suspense, use, useEffect, useReducer, type ComponentType, type ReactNode } from "react";

type Loading<P> = Promise<ComponentType<P>> & { status?: string; value?: ComponentType<P>; reason?: unknown };

// Failed fetches of code, so a boundary can tell them from a bug in the code that did come.
const failed = new WeakSet<object>();

/**
 * A component whose code comes in a chunk of its own (a page, a dialog), fetched when it first renders or ahead of
 * time with preload(). Unlike React.lazy, once the code is in it renders at once: React's use() reads a promise
 * that says it's fulfilled without suspending, so a page fetched ahead shows in the same commit, with no fallback.
 *
 * Code that couldn't come shows the nearest <Retry>, whose button tries again. A fetch ahead that failed (offline
 * for a moment, say) is tried again once something shows the component; one that failed while it was showing isn't,
 * or rendering would try again and again.
 */
export function preloadable<P extends object>(load: () => Promise<ComponentType<P>>) {
  let loading: Loading<P> | undefined;
  let shown = false; // whether a render has waited on `loading`
  const preload = (): Promise<ComponentType<P>> => {
    if (!loading || loading.status === "rejected") {
      shown = false;
      const p: Loading<P> = load().then(
        (code) => {
          p.status = "fulfilled";
          p.value = code;
          return code;
        },
        (e: unknown) => {
          if (e && typeof e === "object") failed.add(e);
          p.status = "rejected";
          p.reason = e;
          throw e;
        },
      );
      p.catch(() => {}); // fetching ahead and failing isn't an error by itself: showing the page says so
      loading = p;
    }
    return loading;
  };
  function Preloadable(props: P) {
    const code = !loading || (loading.status === "rejected" && !shown) ? preload() : loading;
    shown = true;
    const Loaded = use(code);
    return <Loaded {...props} />;
  }
  // Whether the code has come or failed to: either way, rendering it now doesn't wait.
  const settled = () => loading?.status === "fulfilled" || loading?.status === "rejected";
  return Object.assign(Preloadable, { preload, settled });
}

/**
 * `children` (preloadables) once `code` has come, and `fallback` until then. Like <Suspense>, which it also is in
 * case another wait comes up, but with no hold: React keeps content that arrives within 300 ms of a Suspense
 * fallback back until those 300 ms are up, so that a few things arriving close together show at once. For a page
 * or a dialog, waiting for nothing, that's only a late page.
 */
export function WhenLoaded({ code, fallback = null, children }: {
  code: { preload(): Promise<unknown>; settled(): boolean };
  fallback?: ReactNode;
  children: ReactNode;
}) {
  const [, arrived] = useReducer((n: number) => n + 1, 0);
  const settled = code.settled();
  useEffect(() => {
    if (!settled) code.preload().then(arrived, arrived);
  }, [code, settled]);
  return <Suspense fallback={fallback}>{settled ? children : fallback}</Suspense>;
}

/**
 * Around a preloadable whose code may not come (offline, say; a deploy's missing chunks reload the page instead,
 * main.tsx): says so, with a way to try again, instead of the whole app going blank. Any other error goes on up.
 * `what` didn't load: "page" unless said.
 */
export class Retry extends Component<{ retry: () => unknown; what?: string; children: ReactNode }, { error: unknown }> {
  state = { error: null as unknown };

  static getDerivedStateFromError(error: unknown) {
    return { error };
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    if (!(typeof error === "object" && failed.has(error))) throw error;
    const again = () => {
      this.props.retry();
      this.setState({ error: null });
    };
    return (
      <p className="problem" role="alert">
        This {this.props.what ?? "page"} couldn't load. Check your connection, then{" "}
        <button type="button" className="text-button" onClick={again}>
          try again
        </button>
        .
      </p>
    );
  }
}
