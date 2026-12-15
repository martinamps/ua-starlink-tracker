// What PageShell draws above the site bar: the onboard passenger banner, set
// by the server only for a visitor in its audience (passenger-detect.ts), so
// every page shows it without each page threading a prop through.
import { type ReactNode, createContext } from "react";

export const ShellBanner = createContext<ReactNode>(null);
