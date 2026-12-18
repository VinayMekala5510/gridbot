import type { IncomingMessage, ServerResponse } from "node:http";
import { isDocLayout } from "../shared/invoices";
import { z } from "zod";
import { EXCHANGE_IDS } from "../shared/exchanges";
import { attemptLogin, clearSession, sessionUser } from "./auth";
import { hasMasterKey } from "./crypto";
import { listSymbols } from "./exchanges/symbols";
import { AlertError } from "./alerts";
import { TelegramError } from "./telegram";
import { BotManager, UserError } from "./engine/manager";
import { InvoiceError } from "./invoices/service";
import { BillingError } from "./billing/service";
import { AgentiumError } from "./agentium/service";
import { message } from "./engine/grid";

const MAX_BODY = 32 * 1024;
const decimal = z.string().trim().regex(/^\d+(\.\d+)?$/u, "must be a positive number").max(40);

const accountSchema = z.object({
  name: z.string().trim().max(100).default(""),
  exchange: z.enum(EXCHANGE_IDS),
  publicKey: z.string().trim().min(1).max(255),
  secret: z.string().trim().min(1).max(500),
  passphrase: z.string().max(200).optional(),
});

// Empty or missing → null (that side has no limit).
const optionalPrice = z.string().trim().max(40).regex(/^(\d+(\.\d+)?)?$/u, "must be a positive number").nullable().optional()
  .transform(v => (v ? v : null));

const alertSchema = z.object({
  exchange: z.enum(EXCHANGE_IDS),
  symbol: z.string().trim().min(1).max(60),
  upper: optionalPrice,
  lower: optionalPrice,
});

const botSchema = z.object({
  name: z.string().trim().min(1).max(60),
  exchange: z.enum(EXCHANGE_IDS),
  mode: z.enum(["paper", "live"]),
  accountId: z.number().int().positive().nullable(),
  symbol: z.string().trim().min(1).max(40).regex(/^[A-Za-z0-9._/-]+$/u, "letters, digits, - / . _ only"),
  spread: optionalPrice.transform(v => v ?? ""), // basket-grid: filled from the Favour settings
  targetSpread: optionalPrice.transform(v => v ?? ""),
  steps: z.number().int().min(1).max(100),
  stepQty: optionalPrice.transform(v => v ?? ""), // basket-grid: filled from Favour per step qty
  mmQty: optionalPrice.transform(v => v ?? ""),
  upperLimit: decimal,
  lowerLimit: decimal,
  entryPrice: decimal,
  gridModel: z.enum(["step-grid", "basket-grid"]).default("step-grid"),
  totalDistance: optionalPrice,
  basketDistance: optionalPrice,
  favourSpread: optionalPrice,
  favourTargetSpread: optionalPrice,
  favourQty: optionalPrice,
  unfavourSpread: optionalPrice,
  unfavourTargetSpread: optionalPrice,
  unfavourQty: optionalPrice,
  favourStepQty: optionalPrice,
  unfavourStepQty: optionalPrice,
  recoveryQty: optionalPrice,
  maxRecoveryLots: z.number().int().min(1).max(1000).nullable().optional(),
});

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

/** Sends a file download (attachment). */
function sendFile(res: ServerResponse, fileName: string, contentType: string, data: Buffer) {
  res.writeHead(200, {
    "content-type": contentType, "cache-control": "no-store", "content-length": String(data.length),
    "content-disposition": `attachment; filename="${fileName.replace(/[^A-Za-z0-9._-]/gu, "_")}"`,
  });
  res.end(data);
}

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
// Invoices: logos and spreadsheets come as base64 inside JSON, so these routes accept larger bodies.
const INVOICE_BODY = 25 * 1024 * 1024;
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, "must be a date");
const money = z.union([z.string(), z.number()]).transform(v => String(v).trim()).pipe(z.string().max(40));
const partySchema = z.object({
  id: z.number().int().positive().optional(),
  kind: z.enum(["sender", "client", "vendor"]),
  name: z.string().max(200),
  address: z.string().max(500).default(""),
  contact: z.string().max(200).default(""),
  logo: z.string().max(2_000_000).nullable().optional(),
  prefix: z.string().max(20).optional(),
  layout: z.string().max(10).refine(isDocLayout, "unknown document layout").optional(),
});
const layoutPreviewSchema = z.object({
  mode: z.enum(["from", "to"]), layout: z.string().max(10).refine(isDocLayout, "unknown document layout"), senderId: z.coerce.number().int().positive().optional(),
});
const letterheadSchema = z.object({ fileName: z.string().min(1).max(200), data: z.string().min(1).max(8 * 1024 * 1024) });
const walletSchema = z.object({
  id: z.number().int().positive().optional(), label: z.string().max(40), address: z.string().max(200), partyId: z.number().int().positive().nullable().optional(),
});
const fromSchema = z.object({
  mode: z.literal("from"),
  senderId: z.number().int().positive(),
  clientId: z.number().int().positive(),
  rows: z.array(z.object({
    number: z.string().max(80), date: isoDate, description: z.string().max(500), amount: money,
    walletId: z.number().int().positive().nullable(),
    clientId: z.number().int().positive().nullable().optional(),
    senderId: z.number().int().positive().nullable().optional(),
    lines: z.array(z.object({ description: z.string().max(500).default(""), amount: money, wallet: z.string().max(200).optional() })).max(5000).optional(),
  })).max(500),
});
const toSchema = z.object({
  mode: z.literal("to"),
  companyId: z.number().int().positive(),
  vendorId: z.number().int().positive().nullable().default(null),
  title: z.string().max(60).default("Payment Voucher"),
  currency: z.string().max(10).default(""),
  days: z.array(z.object({
    number: z.string().max(80), date: isoDate, description: z.string().max(500).default(""),
    vendorId: z.number().int().positive().nullable().default(null),
    companyId: z.number().int().positive().nullable().default(null),
    payments: z.array(z.object({ wallet: z.string().max(200).default(""), amount: money, description: z.string().max(500).optional() })).max(5000),
  })).max(500),
});
const salesUploadSchema = z.object({
  fileName: z.string().max(200), data: z.string().max(INVOICE_BODY),
  firstNumber: z.string().max(80).default(""), startDate: z.string().max(10).default(""),
  step: z.enum(["day", "month"]).default("day"), description: z.string().max(500).default(""),
  combine: z.boolean().default(false),
  clientId: z.number().int().positive().nullable().default(null),
  senderId: z.number().int().positive().nullable().default(null),
});
const descriptionsImportSchema = z.object({ fileName: z.string().max(200), data: z.string().max(INVOICE_BODY) });
const lineDefaultSchema = z.object({ text: z.string().max(500) });
const descriptionsRemoveSchema = z.object({ ids: z.array(z.number().int().positive()).max(2000) });
const removePartiesSchema = z.object({ kind: z.enum(["sender", "client", "vendor"]), ids: z.array(z.number().int().positive()).max(1000) });
const importSchema = z.object({
  kind: z.enum(["sender", "client", "vendor"]), fileName: z.string().max(200), data: z.string().max(INVOICE_BODY),
});
const uploadSchema = z.object({
  fileName: z.string().max(200), data: z.string().max(INVOICE_BODY),
  firstNumber: z.string().max(80).default(""), description: z.string().max(500).default(""),
  vendorId: z.number().int().positive().nullable().default(null),
});

const agentiumUploadSchema = z.object({ company: z.string().max(40), fileName: z.string().max(200), data: z.string().min(1).max(INVOICE_BODY) });
const agentiumRowSchema = z.object({
  company: z.string().max(40).optional(),
  date: z.string().max(40).nullable().optional(), amount: z.string().max(60).nullable().optional(), tokens: z.string().max(60).nullable().optional(),
  wallet: z.string().max(200).nullable().optional(),
});
const billingUploadSchema = z.object({ fileName: z.string().max(200).default(""), data: z.string().min(1).max(INVOICE_BODY) });

async function readJson(req: IncomingMessage, max = MAX_BODY): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw new UserError("Request body too large");
    chunks.push(chunk as Buffer);
  }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new UserError("Invalid JSON"); }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new UserError(`${issue.path.join(".") || "input"}: ${issue.message}`);
  }
  return result.data;
}

/** Handles /api/* requests. Returns false when the path is not an API route. */
export async function handleApi(manager: BotManager, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (!url.pathname.startsWith("/api/")) return false;
  const method = req.method ?? "GET";

  try {
    // Mutations need a custom header: browsers cannot send it cross-site without a CORS preflight we never allow.
    if (method !== "GET" && req.headers["x-gridbot"] !== "1") return send(res, 403, { error: "Missing x-gridbot header" }), true;

    const path = url.pathname;
    let m: RegExpMatchArray | null;

    if (method === "GET" && path === "/api/snapshot") return send(res, 200, await manager.snapshot()), true;

    if (method === "GET" && path === "/api/stream") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      const push = async () => {
        try { res.write(`data: ${JSON.stringify(await manager.snapshot())}\n\n`); } catch { /* client gone */ }
      };
      await push();
      const timer = setInterval(push, 1000);
      req.on("close", () => clearInterval(timer));
      return true;
    }

    if (method === "POST" && path === "/api/login") {
      const body = parse(z.object({ username: z.string().max(100), password: z.string().max(200) }), await readJson(req));
      const result = attemptLogin(req, res, body.username, body.password);
      return send(res, result.ok ? 200 : result.status, result.ok ? { ok: true } : { error: result.error }), true;
    }

    if (method === "POST" && path === "/api/logout") {
      clearSession(req, res);
      return send(res, 200, { ok: true }), true;
    }

    if (method === "GET" && path === "/api/me") {
      return send(res, 200, { user: sessionUser(req) }), true;
    }

    if (method === "GET" && path === "/api/health") {
      return send(res, 200, { ok: true, masterKey: hasMasterKey() }), true;
    }

    if (method === "GET" && path === "/api/symbols") {
      const exchange = parse(z.enum(EXCHANGE_IDS), url.searchParams.get("exchange"));
      try {
        return send(res, 200, { symbols: await listSymbols(exchange) }), true;
      } catch (err) {
        throw new UserError(`Could not load the symbol list: ${message(err)}`);
      }
    }

    if (method === "GET" && path === "/api/price") {
      const exchange = parse(z.enum(EXCHANGE_IDS), url.searchParams.get("exchange"));
      const symbol = parse(z.string().trim().min(1).max(40), url.searchParams.get("symbol"));
      return send(res, 200, { price: await manager.price(exchange, symbol) }), true;
    }

    if (method === "POST" && path === "/api/accounts") {
      if (!hasMasterKey()) throw new UserError("Server MASTER_KEY is not configured — accounts cannot be stored securely");
      const account = await manager.createAccount(parse(accountSchema, await readJson(req)));
      return send(res, 201, account), true;
    }

    if (method === "DELETE" && (m = path.match(/^\/api\/accounts\/(\d+)$/u))) {
      await manager.deleteAccount(Number(m[1]));
      return send(res, 200, { ok: true }), true;
    }

    if (method === "POST" && path === "/api/bots") {
      const id = await manager.createBot(parse(botSchema, await readJson(req)));
      return send(res, 201, { id }), true;
    }

    if (path === "/api/telegram" || path.startsWith("/api/telegram/")) {
      try {
        if (method === "GET" && path === "/api/telegram") return send(res, 200, manager.telegram.status()), true;
        if (method === "POST" && path === "/api/telegram") {
          if (!hasMasterKey()) throw new UserError("Server MASTER_KEY is not configured — the bot token cannot be stored securely");
          const body = parse(z.object({ token: z.string().max(200).nullable().optional(), chatId: z.string().max(100).nullable().optional() }), await readJson(req));
          return send(res, 200, await manager.telegram.save(body)), true;
        }
        if (method === "POST" && path === "/api/telegram/detect") return send(res, 200, await manager.telegram.detectChat()), true;
        if (method === "POST" && path === "/api/telegram/test") {
          await manager.telegram.send("✅ <b>Gridbot test message</b>\nPrice alerts will be sent to this chat.");
          return send(res, 200, { ok: true }), true;
        }
        if (method === "DELETE" && path === "/api/telegram") { await manager.telegram.clear(); return send(res, 200, { ok: true }), true; }
      } catch (err) {
        if (err instanceof TelegramError) throw new UserError(err.message);
        throw err;
      }
    }

    if (method === "POST" && path === "/api/alerts") {
      const body = parse(alertSchema, await readJson(req));
      try {
        return send(res, 201, await manager.alerts.create(body)), true;
      } catch (err) {
        if (err instanceof AlertError) throw new UserError(err.message);
        throw err;
      }
    }

    if ((m = path.match(/^\/api\/alerts\/(\d+)(\/rearm)?$/u)) && (method === "DELETE" || (method === "POST" && m[2]))) {
      try {
        if (method === "DELETE") await manager.alerts.remove(Number(m[1]));
        else await manager.alerts.rearm(Number(m[1]));
      } catch (err) {
        if (err instanceof AlertError) throw new UserError(err.message);
        throw err;
      }
      return send(res, 200, { ok: true }), true;
    }

    if (method === "GET" && (m = path.match(/^\/api\/bots\/(\d+)\/trades$/u))) {
      return send(res, 200, { trades: await manager.trades(Number(m[1])) }), true;
    }

    if (method === "GET" && (m = path.match(/^\/api\/bots\/(\d+)\/baskets$/u))) {
      return send(res, 200, { baskets: await manager.baskets(Number(m[1])) }), true;
    }

    if (method === "GET" && (m = path.match(/^\/api\/bots\/(\d+)\/roundtrips$/u))) {
      return send(res, 200, { roundtrips: await manager.roundtrips(Number(m[1])) }), true;
    }

    if (method === "POST" && (m = path.match(/^\/api\/bots\/(\d+)\/stop$/u))) {
      await manager.stopBot(Number(m[1]));
      return send(res, 200, { ok: true }), true;
    }

    if (method === "POST" && (m = path.match(/^\/api\/bots\/(\d+)\/archive$/u))) {
      await manager.archiveBot(Number(m[1]));
      return send(res, 200, { ok: true }), true;
    }

    if (method === "POST" && path === "/api/kill-all") {
      return send(res, 200, await manager.killAll()), true;
    }

    if (path === "/api/invoices" || path.startsWith("/api/invoices/")) {
      const inv = manager.invoices;
      try {
        if (method === "GET" && path === "/api/invoices") return send(res, 200, { invoices: await inv.history() }), true;
        if (method === "GET" && path === "/api/invoices/setup") return send(res, 200, await inv.setup()), true;
        if (method === "DELETE" && path === "/api/invoices/history") return send(res, 200, { removed: await inv.clearHistory() }), true;
        if (method === "DELETE" && (m = path.match(/^\/api\/invoices\/(\d+)$/u))) {
          await inv.deleteInvoice(Number(m[1]));
          return send(res, 200, { ok: true }), true;
        }
        if (method === "GET" && path === "/api/invoices/sample.xlsx") {
          return sendFile(res, "payments-sample.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", await inv.sample()), true;
        }
        if (method === "POST" && path === "/api/invoices/parties") {
          return send(res, 200, await inv.saveParty(parse(partySchema, await readJson(req, INVOICE_BODY)))), true;
        }
        if (method === "POST" && path === "/api/invoices/descriptions/import") {
          const body = parse(descriptionsImportSchema, await readJson(req, INVOICE_BODY));
          return send(res, 200, await inv.importDescriptions(body.fileName, body.data)), true;
        }
        if (method === "POST" && path === "/api/invoices/descriptions/remove") {
          return send(res, 200, { removed: await inv.removeDescriptions(parse(descriptionsRemoveSchema, await readJson(req)).ids) }), true;
        }
        if (method === "POST" && path === "/api/invoices/descriptions/default") {
          return send(res, 200, { lineDefault: await inv.setLineDefault(parse(lineDefaultSchema, await readJson(req)).text) }), true;
        }
        if (method === "DELETE" && path === "/api/invoices/descriptions") {
          return send(res, 200, { removed: await inv.removeDescriptions(null) }), true;
        }
        if (method === "POST" && path === "/api/invoices/parties/remove") {
          const body = parse(removePartiesSchema, await readJson(req));
          return send(res, 200, await inv.removeParties(body.kind, body.ids)), true;
        }
        if (method === "DELETE" && path === "/api/invoices/vendors") {
          return send(res, 200, { removed: await inv.clearVendors() }), true;
        }
        if (method === "DELETE" && (m = path.match(/^\/api\/invoices\/parties\/(\d+)$/u))) {
          await inv.deleteParty(Number(m[1]));
          return send(res, 200, { ok: true }), true;
        }
        if (method === "POST" && path === "/api/invoices/wallets") {
          return send(res, 200, await inv.saveWallet(parse(walletSchema, await readJson(req)))), true;
        }
        if (method === "POST" && (m = path.match(/^\/api\/invoices\/wallets\/(\d+)\/primary$/u))) {
          return send(res, 200, await inv.choosePrimaryWallet(Number(m[1]))), true;
        }
        if (method === "DELETE" && (m = path.match(/^\/api\/invoices\/wallets\/(\d+)$/u))) {
          await inv.deleteWallet(Number(m[1]));
          return send(res, 200, { ok: true }), true;
        }
        if (method === "GET" && path === "/api/invoices/layout-preview") {
          const q = parse(layoutPreviewSchema, Object.fromEntries(url.searchParams));
          const { fileName, docx } = await inv.layoutPreview(q.mode, q.layout, q.senderId);
          return sendFile(res, fileName, "application/vnd.openxmlformats-officedocument.wordprocessingml.document", docx), true;
        }
        if (method === "GET" && (m = path.match(/^\/api\/invoices\/sample-(sales|parties|companies|clients)\.xlsx$/u))) {
          const kind = m[1] as "sales" | "parties" | "companies" | "clients";
          const name = { sales: "sales-invoices-sample.xlsx", companies: "our-companies-sample.xlsx", clients: "bill-to-sample.xlsx", parties: "companies-sample.xlsx" }[kind];
          return sendFile(res, name,
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", await inv.sample(kind)), true;
        }
        if (method === "POST" && path === "/api/invoices/parse-sales") {
          const { fileName, data, ...fill } = parse(salesUploadSchema, await readJson(req, INVOICE_BODY));
          return send(res, 200, await inv.parseSales(fileName, data, fill)), true;
        }
        if ((method === "POST" || method === "DELETE") && (m = path.match(/^\/api\/invoices\/parties\/(\d+)\/letterhead$/u))) {
          if (method === "DELETE") {
            await inv.removeLetterhead(Number(m[1]));
            return send(res, 200, { ok: true }), true;
          }
          const body = parse(letterheadSchema, await readJson(req, INVOICE_BODY));
          return send(res, 200, await inv.saveLetterhead(Number(m[1]), body.fileName, body.data)), true;
        }
        if (method === "POST" && path === "/api/invoices/parties/import") {
          const body = parse(importSchema, await readJson(req, INVOICE_BODY));
          return send(res, 200, await inv.importParties(body.kind, body.fileName, body.data)), true;
        }
        if (method === "POST" && path === "/api/invoices/parse") {
          const body = parse(uploadSchema, await readJson(req, INVOICE_BODY));
          return send(res, 200, await inv.parseUpload(body.fileName, body.data, body.firstNumber, body.description, body.vendorId)), true;
        }
        if (method === "POST" && path === "/api/invoices/generate") {
          const raw = await readJson(req, INVOICE_BODY) as { mode?: string };
          const result = raw?.mode === "to" ? await inv.generateTo(parse(toSchema, raw)) : await inv.generateFrom(parse(fromSchema, raw));
          return send(res, 201, result), true;
        }
        if (method === "GET" && (m = path.match(/^\/api\/invoices\/(\d+)\/file$/u))) {
          const f = await inv.file(Number(m[1]));
          return sendFile(res, f.fileName, DOCX, f.docx), true;
        }
        if (method === "GET" && (m = path.match(/^\/api\/invoices\/batch\/([0-9a-f-]{6,40})\/zip$/u))) {
          const z = await inv.zip(m[1]);
          return sendFile(res, z.fileName, "application/zip", z.data), true;
        }
      } catch (err) {
        if (err instanceof InvoiceError) throw new UserError(err.message);
        throw err;
      }
    }

    if (path === "/api/agentium" || path.startsWith("/api/agentium/")) {
      const ag = manager.agentium;
      try {
        if (method === "GET" && path === "/api/agentium") return send(res, 200, await ag.state()), true;
        if (method === "POST" && path === "/api/agentium/upload") {
          const body = parse(agentiumUploadSchema, await readJson(req, INVOICE_BODY));
          return send(res, 200, await ag.upload(body.company, body.fileName, body.data)), true;
        }
        if (method === "POST" && path === "/api/agentium/invoices") {
          const body = parse(agentiumRowSchema, await readJson(req));
          return send(res, 200, await ag.add(body.company, body)), true;
        }
        const fileOf = /^\/api\/agentium\/invoices\/(\d+)\/file$/u.exec(path);
        if (fileOf && method === "GET") {
          const f = await ag.file(Number(fileOf[1]));
          // View opens PDFs and CSVs in the browser; everything else (and ?download=1) downloads. The sandbox CSP
          // keeps an uploaded file from running anything on this site.
          const inline = url.searchParams.get("download") !== "1" && /^(application\/pdf|text\/csv)$/u.test(f.mime);
          const ascii = f.fileName.replace(/[^A-Za-z0-9._ -]/gu, "_");
          res.writeHead(200, {
            "content-type": inline && f.mime === "text/csv" ? "text/plain; charset=utf-8" : f.mime,
            "content-length": String(f.data.length), "cache-control": "private, no-store",
            "content-disposition": `${inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(f.fileName)}`,
            "x-content-type-options": "nosniff",
            // Chrome won't show a PDF in a sandboxed page; its viewer keeps PDF content away from this site anyway.
            ...(f.mime === "application/pdf" ? {} : { "content-security-policy": "sandbox" }),
          });
          return res.end(f.data), true;
        }
        const paidOf = /^\/api\/agentium\/invoices\/(\d+)\/paid$/u.exec(path);
        if (paidOf && method === "POST") {
          const body = parse(z.object({ paid: z.boolean() }), await readJson(req));
          return send(res, 200, await ag.setPaid(Number(paidOf[1]), body.paid)), true;
        }
        const one = /^\/api\/agentium\/invoices\/(\d+)$/u.exec(path);
        if (one && method === "POST") return send(res, 200, await ag.update(Number(one[1]), parse(agentiumRowSchema, await readJson(req)))), true;
        if (one && method === "DELETE") return await ag.remove(Number(one[1])), send(res, 200, { ok: true }), true;
        // One-click exports: every original file in company folders, and one workbook with a sheet per company.
        if (method === "GET" && path === "/api/agentium/export/invoices.zip") {
          const z = await ag.zip();
          return sendFile(res, z.fileName, "application/zip", z.data), true;
        }
        if (method === "GET" && path === "/api/agentium/export/master.xlsx") {
          const x = await ag.masterXlsx();
          return sendFile(res, x.fileName, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", x.data), true;
        }
        const csv = /^\/api\/agentium\/([a-z]+)\.csv$/u.exec(path);
        if (csv && method === "GET") {
          const file = await ag.csv(csv[1]);
          return sendFile(res, file.fileName, "text/csv; charset=utf-8", file.data), true;
        }
      } catch (err) {
        if (err instanceof AgentiumError) throw new UserError(err.message);
        throw err;
      }
    }

    if (path === "/api/billing" || path.startsWith("/api/billing/")) {
      const bill = manager.billing;
      try {
        if (method === "GET" && path === "/api/billing/setup") return send(res, 200, await bill.setup()), true;
        if (method === "GET" && path === "/api/billing/layout") {
          const img = await bill.layoutImage();
          if (!img) return send(res, 404, { error: "No layout uploaded" }), true;
          res.writeHead(200, { "content-type": img.mime, "cache-control": "private, max-age=31536000, immutable", "content-length": String(img.data.length) });
          return res.end(img.data), true;
        }
        if (method === "POST" && path === "/api/billing/layout") {
          const body = parse(billingUploadSchema, await readJson(req, INVOICE_BODY));
          return send(res, 200, await bill.saveLayout(body.fileName, body.data)), true;
        }
        if (method === "DELETE" && path === "/api/billing/layout") return send(res, 200, await bill.removeLayout()), true;
        if (method === "GET" && path === "/api/billing/font") {
          const font = await bill.fontFile();
          if (!font) return send(res, 404, { error: "No custom font uploaded" }), true;
          res.writeHead(200, { "content-type": font.mime, "cache-control": "private, max-age=31536000, immutable", "content-length": String(font.data.length) });
          return res.end(font.data), true;
        }
        if (method === "POST" && path === "/api/billing/font") {
          const body = parse(billingUploadSchema, await readJson(req, INVOICE_BODY));
          return send(res, 200, await bill.saveFont(body.fileName, body.data)), true;
        }
        if (method === "DELETE" && path === "/api/billing/font") return send(res, 200, await bill.removeFont()), true;
        if (method === "POST" && path === "/api/billing/positions") {
          const body = (await readJson(req)) as { positions?: unknown };
          return send(res, 200, { positions: await bill.savePositions(body.positions) }), true;
        }
        if (method === "POST" && path === "/api/billing/items") {
          const body = parse(billingUploadSchema, await readJson(req, INVOICE_BODY));
          return send(res, 200, await bill.importItems(body.fileName, body.data)), true;
        }
        if (method === "DELETE" && path === "/api/billing/items") return await bill.clearItems(), send(res, 200, { ok: true }), true;
        if (method === "GET" && path === "/api/billing/sample-items.xlsx") {
          return sendFile(res, "billing-items-sample.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", await bill.sampleItems()), true;
        }
      } catch (err) {
        if (err instanceof BillingError) throw new UserError(err.message);
        throw err;
      }
    }

    return send(res, 404, { error: "Not found" }), true;
  } catch (err) {
    if (err instanceof UserError) return send(res, 400, { error: err.message }), true;
    console.error(`API ${method} ${url.pathname} failed:`, err);
    return send(res, 500, { error: `Server error: ${message(err)}` }), true;
  }
}
