declare module "domhandler" {
  export interface AnyNode {
    tagName?: string;
    name?: string;
    type?: string;
    data?: string;
    attribs?: Record<string, string>;
    children?: AnyNode[];
    parent?: AnyNode | null;
  }
}

declare module "cheerio" {
  import type { AnyNode } from "domhandler";

  export interface Cheerio {
    readonly length: number;
    [index: number]: AnyNode | undefined;
    find(selector: string): Cheerio;
    first(): Cheerio;
    clone(): Cheerio;
    replaceWith(content: string): Cheerio;
    remove(): Cheerio;
    text(): string;
    attr(name: string): string | undefined;
    toArray(): AnyNode[];
    each(callback: (index: number, element: AnyNode) => void): Cheerio;
  }

  export interface CheerioAPI {
    (selector: string | AnyNode): Cheerio;
  }

  export function load(html: string): CheerioAPI;
}
