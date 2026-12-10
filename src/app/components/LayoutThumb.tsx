import type { ReactElement } from "react";
import { DETAIL_STYLES, HEADER_STYLES, layoutSpec, TABLE_STYLES, WALLET_STYLES } from "../../shared/invoices";
import type { DocLayout, LayoutSpec } from "../../shared/invoices";

/** Classic drawn with the same parts: split header, two columns, coloured grid, bottom wallet card, Calibri. */
const CLASSIC: LayoutSpec = { header: 0, details: 0, table: 0, family: 1, font: "Calibri", wallet: 0, palette: 0 };

const W = 120, H = 170, M = 8;
const DARK = "#1E293B", GREY = "#CBD5E1", LIGHT = "#F1F5F9", SHADE = "#E5E7EB";

/** A rounded bar standing in for a line of text. */
const bar = (x: number, y: number, w: number, fill = GREY, h = 2.4) => <rect x={x} y={y} width={w} height={h} rx={h / 2} fill={fill} />;

function header(kind: number, x: number, w: number, accent: string): { el: ReactElement; bottom: number } {
  if (kind === 0) return { bottom: 38, el: <g>
    {bar(x, 12, 34, DARK, 3.4)}{bar(x, 18, 28)}{bar(x, 22.5, 24)}{bar(x, 27, 20)}
    {bar(x + w - 34, 12, 34, accent, 5)}{bar(x + w - 20, 20, 20)}
    <rect x={x} y={34} width={w} height={1.4} fill={accent} />
  </g> };
  if (kind === 1) return { bottom: 38, el: <g>
    <rect x={x} y={M} width={w} height={26} fill={DARK} />
    {bar(x + 5, 13, 32, "#FFFFFF", 3.4)}{bar(x + 5, 19, 26, "#94A3B8")}{bar(x + 5, 23.5, 22, "#94A3B8")}
    {bar(x + w - 33, 13, 28, "#FFFFFF", 5)}{bar(x + w - 21, 21, 16, "#CBD5E1")}
    <rect x={x} y={34} width={w} height={1.6} fill={accent} />
  </g> };
  if (kind === 2) return { bottom: 42, el: <g>
    {bar(x + w / 2 - 20, 11, 40, DARK, 3.4)}{bar(x + w / 2 - 15, 17, 30)}{bar(x + w / 2 - 12, 21.5, 24)}
    <rect x={x} y={27} width={w} height={0.6} fill="#9CA3AF" />
    {[0, 1, 2, 3, 4, 5, 6].map(i => <rect key={i} x={x + w / 2 - 17 + i * 5} y={31} width={3.2} height={4.4} fill={accent} />)}
    {bar(x + w / 2 - 8, 38, 16)}
  </g> };
  if (kind === 3) return { bottom: 34, el: <g>
    {bar(x, 11, 40, accent, 5)}{bar(x, 20, 30, DARK, 3)}{bar(x, 25.5, 24)}{bar(x, 29.5, 20)}
  </g> };
  return { bottom: 40, el: <g>
    {bar(x, 16, 36, DARK, 6)}{bar(x, 26, 20, accent, 3)}
    {bar(x + w - 44, 11, 40, DARK, 3)}{bar(x + w - 34, 17, 30)}{bar(x + w - 30, 21.5, 26)}{bar(x + w - 24, 26, 20)}
    <rect x={x + w - 2} y={10} width={2} height={20} fill={accent} />
    <rect x={x} y={36} width={w} height={0.8} fill={SHADE} />
  </g> };
}

function details(kind: number, x: number, y: number, w: number, accent: string): { el: ReactElement; bottom: number } {
  if (kind === 0) return { bottom: y + 22, el: <g>
    {bar(x, y, 14, accent, 2)}{bar(x, y + 4, 30, DARK, 2.8)}{bar(x, y + 9, 24)}{bar(x, y + 13, 20)}
    {bar(x + w / 2 + 4, y, 14, accent, 2)}{[0, 1, 2, 3].map(i => <g key={i}>{bar(x + w / 2 + 4, y + 4 + i * 4, 32 - i * 3)}</g>)}
  </g> };
  if (kind === 1) {
    const cw = [w * 0.34, w * 0.22, w * 0.22, w * 0.22];
    let cx = x;
    return { bottom: y + 20, el: <g>{cw.map((c, i) => {
      const el = <g key={i}><rect x={cx} y={y} width={c - 1.2} height={16} fill={LIGHT} />{bar(cx + 2.5, y + 3, Math.min(12, c - 5), accent, 2)}{bar(cx + 2.5, y + 8, c - 7, DARK, 2.6)}</g>;
      cx += c;
      return el;
    })}</g> };
  }
  const bw = w * 0.46, bx = x + w - bw;
  return { bottom: y + 22, el: <g>
    {bar(x, y, 14, accent, 2)}{bar(x, y + 4, 30, DARK, 2.8)}{bar(x, y + 9, 24)}{bar(x, y + 13, 20)}
    {[0, 1, 2].map(i => <g key={i}>
      <rect x={bx} y={y + i * 6} width={bw * 0.4} height={6} fill={LIGHT} stroke="#9CA3AF" strokeWidth={0.5} />
      <rect x={bx + bw * 0.4} y={y + i * 6} width={bw * 0.6} height={6} fill="#FFFFFF" stroke="#9CA3AF" strokeWidth={0.5} />
      {bar(bx + bw - 15, y + i * 6 + 2, 12, DARK, 2)}
    </g>)}
  </g> };
}

function lineTable(kind: number, x: number, y: number, w: number, accent: string, soft: string): { el: ReactElement; bottom: number } {
  const rows = 3, rh = 6.5, aw = w * 0.3;
  const body = (i: number, top: number) => <g key={i}>{bar(x + 3, top + 2.2, w * 0.4)}{bar(x + w - 14, top + 2.2, 11)}</g>;
  if (kind === 0) return { bottom: y + rh * (rows + 2), el: <g>
    <rect x={x} y={y} width={w} height={rh} fill={accent} />{bar(x + 3, y + 2.2, 18, "#FFFFFF", 2)}{bar(x + w - 16, y + 2.2, 13, "#FFFFFF", 2)}
    {Array.from({ length: rows }, (_, i) => <g key={i}><rect x={x} y={y + rh * (i + 1)} width={w} height={rh} fill="#FFFFFF" stroke={GREY} strokeWidth={0.5} />
      <rect x={x + w - aw} y={y + rh * (i + 1)} width={aw} height={rh} fill="none" stroke={GREY} strokeWidth={0.5} />{body(i, y + rh * (i + 1))}</g>)}
    <rect x={x} y={y + rh * (rows + 1)} width={w} height={rh} fill={soft} stroke={GREY} strokeWidth={0.5} />
    {bar(x + 3, y + rh * (rows + 1) + 2.2, 14, DARK, 2.2)}{bar(x + w - 16, y + rh * (rows + 1) + 2.2, 13, accent, 2.2)}
  </g> };
  if (kind === 1) return { bottom: y + rh * (rows + 2), el: <g>
    {bar(x + 1, y + 2, 18, DARK, 2)}{bar(x + w - 15, y + 2, 14, DARK, 2)}<rect x={x} y={y + rh - 1} width={w} height={1.2} fill={DARK} />
    {Array.from({ length: rows }, (_, i) => <g key={i}>{body(i, y + rh * (i + 1))}<rect x={x} y={y + rh * (i + 2) - 0.6} width={w} height={0.4} fill={SHADE} /></g>)}
    <rect x={x} y={y + rh * (rows + 1)} width={w} height={1.2} fill={DARK} />
    {bar(x + w * 0.45, y + rh * (rows + 1) + 2.6, 18, DARK, 2.4)}{bar(x + w - 16, y + rh * (rows + 1) + 2.6, 15, accent, 2.6)}
  </g> };
  if (kind === 2) return { bottom: y + rh * (rows + 1) + 16, el: <g>
    {bar(x + 1, y + 2, 18, accent, 2)}{bar(x + w - 15, y + 2, 14, accent, 2)}<rect x={x} y={y + rh - 1} width={w} height={1} fill={accent} />
    {Array.from({ length: rows }, (_, i) => <g key={i}>{i % 2 === 0 && <rect x={x} y={y + rh * (i + 1)} width={w} height={rh} fill={LIGHT} />}{body(i, y + rh * (i + 1))}</g>)}
    <rect x={x + w - 42} y={y + rh * (rows + 1) + 3} width={42} height={11} fill={accent} />
    {bar(x + w - 18, y + rh * (rows + 1) + 5, 14, "#FFFFFF", 1.6)}{bar(x + w - 26, y + rh * (rows + 1) + 9, 22, "#FFFFFF", 2.6)}
  </g> };
  return { bottom: y + rh * (rows + 2), el: <g>
    <rect x={x} y={y} width={w} height={rh * (rows + 2)} fill="#FFFFFF" stroke={GREY} strokeWidth={0.5} />
    <rect x={x} y={y} width={w} height={rh} fill={soft} />{bar(x + 4, y + 2.2, 18, accent, 2)}{bar(x + w - 16, y + 2.2, 13, accent, 2)}
    {Array.from({ length: rows }, (_, i) => <g key={i}>{body(i, y + rh * (i + 1))}<rect x={x} y={y + rh * (i + 2) - 0.3} width={w} height={0.3} fill={SHADE} /></g>)}
    <rect x={x} y={y + rh * (rows + 1)} width={w} height={0.8} fill={accent} />
    {bar(x + 4, y + rh * (rows + 1) + 2.2, 16, DARK, 2.4)}{bar(x + w - 16, y + rh * (rows + 1) + 2.2, 13, accent, 2.4)}
    <rect x={x} y={y} width={2.4} height={rh * (rows + 2)} fill={accent} />
  </g> };
}

function walletCard(kind: number, x: number, y: number, w: number, accent: string, soft: string): ReactElement {
  if (kind === 0) return <g><rect x={x} y={y} width={w} height={13} fill={soft} stroke={accent} strokeWidth={0.6} />{bar(x + 3, y + 3, 22, accent, 2)}{bar(x + 3, y + 7.5, 60, "#94A3B8", 2)}</g>;
  if (kind === 1) return <g><rect x={x} y={y} width={w} height={8} fill={DARK} />{bar(x + 3, y + 2.8, 20, "#FFFFFF", 2.2)}{bar(x + 26, y + 2.8, 50, "#94A3B8", 2.2)}</g>;
  const bw = w * 0.5;
  return <g><rect x={x + w - bw} y={y} width={bw} height={18} fill={soft} /><rect x={x + w - bw} y={y} width={1.6} height={18} fill={accent} />
    {bar(x + w - bw + 4, y + 3, 10, accent, 1.8)}{bar(x + w - bw + 4, y + 6.5, 24, DARK, 3)}{bar(x + w - bw + 4, y + 11.5, 14, accent, 1.8)}{bar(x + w - bw + 4, y + 14.5, bw - 8, "#94A3B8", 1.6)}</g>;
}

/**
 * A small drawing of a document model (header, details, line table, wallet position) with its font,
 * drawn from the same parts the .docx builder uses.
 */
export function LayoutThumb({ layout, accent = "#F97316", soft = "#FFF7ED", colorName }: { layout: DocLayout; accent?: string; soft?: string; colorName?: string }) {
  const spec = layoutSpec(layout) ?? CLASSIC;
  const strip = spec.header === 3;
  const x = strip ? M + 12 : M, w = W - M - x;
  const h = header(spec.header, x, w, accent);
  const d = details(spec.details, x, h.bottom + 6, w, accent);
  const side = spec.wallet === 2;
  const tableY = d.bottom + (side ? 24 : 4);
  const t = lineTable(spec.table, x, tableY, w, accent, soft);
  const parts = [
    `${HEADER_STYLES[spec.header]} header`, `${DETAIL_STYLES[spec.details]} details`, TABLE_STYLES[spec.table], `Wallet: ${WALLET_STYLES[spec.wallet]}`,
    ...(colorName ? [`Colour: ${colorName}`] : []),
  ];
  return (
    <figure className="layout-thumb" aria-label={`Preview: ${parts.join(", ")}, ${spec.font} font`}>
      <svg viewBox={`0 0 ${W} ${H}`} width={W * 1.3} height={H * 1.3} role="img">
        <rect x={0.5} y={0.5} width={W - 1} height={H - 1} rx={3} fill="#FFFFFF" stroke="#D1D5DB" />
        {strip && <rect x={M} y={M} width={6} height={H - M * 2 - 8} fill={accent} />}
        {h.el}{d.el}
        {side && walletCard(2, x, d.bottom + 2, w, accent, soft)}
        {t.el}
        {!side && walletCard(spec.wallet, x, t.bottom + 6, w, accent, soft)}
        {bar(W / 2 - 22, H - 6, 44, SHADE, 1.6)}
      </svg>
      <figcaption>
        <span className="layout-font" style={{ fontFamily: `"${spec.font}", sans-serif` }}>Aa</span>
        <span>{spec.font}</span>
      </figcaption>
      <ul className="layout-parts">{parts.map(p => <li key={p}>{p}</li>)}</ul>
    </figure>
  );
}
