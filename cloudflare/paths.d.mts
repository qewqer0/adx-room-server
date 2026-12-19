export const linkRoute: string;
export const packetSize: number;
export const zipLimit: number;
export const requestNames: string[];
export const responseNames: string[];
export function maxInput(method: string, path: string): number;
export function validRequest(method: string, path: string): boolean;
export function roomMatch(path: string): boolean;
export function routed(method: string, path: string): boolean;
