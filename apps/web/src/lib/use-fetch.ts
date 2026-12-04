"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, errorMessage } from "./api";

/**
 * Loads `path` on mount and whenever it changes; `reload()` refetches (after a mutation or on a poll).
 *  - A slow response for an OLD path never overwrites the result for the current one.
 *  - `error` is reported only when there is nothing to show: a failed background refresh keeps the data already on screen.
 */
export function useFetch<T>(path: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(path !== null);
  const latest = useRef(0);        // id of the newest request
  const loadedPath = useRef<string | null>(null); // path that `data` belongs to

  const load = useCallback(async () => {
    if (path === null) return;
    const id = ++latest.current;
    try {
      const result = await api<T>(path);
      if (id !== latest.current) return;
      loadedPath.current = path;
      setData(result);
      setError(null);
    } catch (e) {
      if (id !== latest.current) return;
      if (loadedPath.current !== path) setData(null); // the old data answers a different question: don't show it next to this error
      setError(errorMessage(e));
    } finally {
      if (id === latest.current) setLoading(false);
    }
  }, [path]);

  useEffect(() => { setLoading(true); void load(); }, [load]);
  return { data, error: data ? null : error, loading, reload: load };
}
