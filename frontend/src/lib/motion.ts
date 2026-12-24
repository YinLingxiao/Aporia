/** 设置里的「界面动效：减弱」改的是 <html data-motion>，和系统的减弱动态效果同样算数 */
export function motionReduced(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement?.dataset?.motion === "reduced"
    || Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

export const scrollBehavior = (): ScrollBehavior => (motionReduced() ? "auto" : "smooth");
