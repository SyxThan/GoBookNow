import { createHmac, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import type { BrowserContext, Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { bankQrEnvironment } from "./bank-qr-fixtures";
import { test, expect } from "./fixtures";

const bankQrEndpoint = "/api/v1/payments/sepay/bank-qr";
const qrOrigin = "https://vietqr.app";
const backendRequire = createRequire(
  new URL("../../../backend/package.json", import.meta.url),
);
const qr = backendRequire("qrcode") as {
  toBuffer(data: string): Promise<Buffer>;
};

async function setupPage(context: BrowserContext) {
  const page = await context.newPage();
  const unexpected: string[] = [];
  const qrRequests: URL[] = [];
  const allowed = new Set([
    process.env.E2E_BASE_URL,
    process.env.BACKEND_BASE_URL,
  ]);
  page.on("pageerror", () => unexpected.push("Uncaught frontend error"));
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (allowed.has(url.origin)) return route.continue();
    if (
      url.origin === qrOrigin &&
      url.pathname === "/img" &&
      request.resourceType() === "image"
    ) {
      qrRequests.push(url);
      // Fulfill only the image locally. Authentication, checkout, writes and reads hit the real API.
      return route.fulfill({
        status: 200,
        contentType: "image/png",
        body: await qr.toBuffer(url.href),
      });
    }
    unexpected.push(`Blocked unexpected external origin ${url.origin}`);
    await route.abort("blockedbyclient");
  });
  return { page, qrRequests, unexpected };
}

async function registerAndLogin(page: Page) {
  const email = `bank-e2e-${randomUUID()}@example.invalid`;
  const password = "E2e-Bank-Customer-Password-2026";
  await page.goto("/register");
  await page.getByLabel("Họ và tên", { exact: true }).fill("Bank QR Customer");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Mật khẩu", { exact: true }).fill(password);
  await page.getByLabel("Xác nhận mật khẩu", { exact: true }).fill(password);
  await page
    .getByRole("button", { name: "Tạo tài khoản", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Đăng ký thành công" }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Đăng nhập", exact: true }).click();
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Mật khẩu", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  await expect(page).toHaveURL(/\/services$/);
}

async function hold(page: Page, slug: string, voucherCode?: string) {
  await page.goto(`/services/${slug}`);
  await page.getByRole("radio").click();
  await page.getByRole("button", { name: "Tăng số lượng" }).click();
  await page
    .getByRole("button", {
      name:
        page.viewportSize()!.width < 1024 ? "Tiếp tục đến tóm tắt" : "Tiếp tục",
      exact: true,
    })
    .click();
  if (voucherCode) {
    await page.getByLabel("Mã voucher", { exact: true }).fill(voucherCode);
    await page.getByRole("button", { name: "Áp dụng", exact: true }).click();
    await expect(
      page.getByText(`Voucher ${voucherCode}`, { exact: true }),
    ).toBeVisible();
  }
  const responsePromise = page.waitForResponse(
    (response) =>
      response.url().endsWith("/bookings/hold") &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Giữ chỗ", exact: true }).click();
  const response = await responsePromise;
  expect(response.status()).toBe(201);
  const { id } = (await response.json()) as { id: string };
  return id;
}

async function startQr(page: Page, buttonName: string) {
  const responsePromise = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === bankQrEndpoint &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: buttonName, exact: true }).click();
  expect((await responsePromise).status()).toBe(201);
  const panel = page.getByRole("region", { name: "Thanh toán bằng VietQR" });
  await expect(panel).toBeVisible();
  return panel;
}

function bankDelivery(id: number, reference: string, amount: bigint) {
  const transactionDate = new Date(Date.now() + 7 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 19)
    .replace("T", " ");
  return JSON.stringify({
    id,
    gateway: "TPBank",
    transactionDate,
    accountNumber: bankQrEnvironment.SEPAY_BANK_QR_ACCOUNT_NUMBER,
    code: reference,
    content: reference,
    transferType: "in",
    transferAmount: Number(amount),
    referenceCode: `SYNTHETIC-E2E-${id}`,
  });
}

async function deliverBankPayment(body: string) {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const hmac = createHmac("sha256", bankQrEnvironment.SEPAY_BANK_WEBHOOK_SECRET)
    .update(`${timestamp}.${body}`)
    .digest("hex");
  // Node fetch keeps the test signing key and payload out of browser traces.
  const response = await fetch(
    `${process.env.BACKEND_BASE_URL}/api/v1/webhooks/sepay/bank-transactions`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-SePay-Timestamp": timestamp,
        "X-SePay-Signature": `sha256=${hmac}`,
      },
      body,
    },
  );
  expect(response.status).toBe(201);
  expect(await response.json()).toEqual({ success: true });
}

test("Customer sees and restores a real Bank QR checkout and only the webhook issues tickets", async ({
  context,
  catalog,
  domain,
}) => {
  const { page, qrRequests, unexpected } = await setupPage(context);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await registerAndLogin(page);
  const voucher = await domain.voucher();
  const id = await hold(page, catalog.slug, voucher.code);
  const checkoutUrl = page.url();
  const panel = await startQr(page, "Thanh toán với SePay");
  expect(page.url()).toBe(checkoutUrl);

  const pending = await domain.loadBooking(id);
  const payment = pending.payment!;
  expect(payment.attempts).toHaveLength(1);
  expect(payment.amount).toBe(540_000n);
  const attempt = payment.attempts[0]!;
  expect(attempt).toMatchObject({
    method: "BANK_QR",
    status: "PENDING",
    amount: 540_000n,
  });
  expect(attempt.merchantReference).toMatch(/^GBQ[A-F0-9]{20}$/);

  await expect(
    panel.getByText(attempt.merchantReference, { exact: true }),
  ).toBeVisible();
  await expect(
    panel.getByText(bankQrEnvironment.SEPAY_BANK_QR_ACCOUNT_NUMBER, {
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    panel.getByText(bankQrEnvironment.SEPAY_BANK_QR_ACCOUNT_NAME, {
      exact: false,
    }),
  ).toBeVisible();
  await expect(panel.getByText(/540[.,]000\s*(₫|đ|VND)/i)).toBeVisible();
  const image = panel.getByRole("img", { name: "Mã VietQR thanh toán" });
  await expect(image).toBeVisible();
  await expect
    .poll(() => image.evaluate((item: HTMLImageElement) => item.naturalWidth))
    .toBeGreaterThan(0);
  expect(Object.fromEntries(qrRequests[0]!.searchParams)).toEqual({
    acc: bankQrEnvironment.SEPAY_BANK_QR_ACCOUNT_NUMBER,
    bank: "TPBank",
    amount: payment.amount.toString(),
    des: attempt.merchantReference,
  });
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(page.viewportSize()!.width);
  const accessibility = await new AxeBuilder({ page })
    .include("main")
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(accessibility.violations).toEqual([]);
  for (const [label, expected] of [
    ["Sao chép số tài khoản", bankQrEnvironment.SEPAY_BANK_QR_ACCOUNT_NUMBER],
    ["Sao chép nội dung chuyển khoản", attempt.merchantReference],
  ] as const) {
    await panel.getByRole("button", { name: label, exact: true }).click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(expected);
  }

  await page.reload();
  await expect(
    panel.getByText(attempt.merchantReference, { exact: true }),
  ).toBeVisible();
  expect(
    (await domain.loadBooking(id)).payment?.attempts.map(({ id }) => id),
  ).toEqual([attempt.id]);

  await page.goto(`/payment/result?paymentId=${payment.id}&return=success`);
  await expect(
    page.getByRole("heading", { name: "Đang xác nhận thanh toán" }),
  ).toBeVisible();
  expect((await domain.loadBooking(id)).payment?.status).toBe("PENDING");
  expect(await domain.prisma.ticket.count()).toBe(0);

  await page.goBack();
  await expect(
    panel.getByText(attempt.merchantReference, { exact: true }),
  ).toBeVisible();
  const body = bankDelivery(15001, attempt.merchantReference, payment.amount);
  await deliverBankPayment(body);
  await expect(
    page.getByRole("heading", { name: "Thanh toán thành công" }),
  ).toBeVisible();
  const issued = await domain.prisma.ticket.findMany({
    where: { bookingItem: { bookingId: id } },
    orderBy: { sequenceNo: "asc" },
  });
  expect(issued).toHaveLength(2);
  await deliverBankPayment(body);
  expect(
    await domain.prisma.ticket.findMany({
      where: { bookingItem: { bookingId: id } },
      orderBy: { sequenceNo: "asc" },
    }),
  ).toEqual(issued);
  expect(await domain.prisma.paymentProviderTransaction.count()).toBe(1);
  await page.getByRole("link", { name: "Xem vé QR", exact: true }).click();
  await expect(page).toHaveURL(`/bookings/${id}#tickets`);
  expect(unexpected).toEqual([]);
});

test("Expired Bank QR on booking tracking leads to payment support and never issues tickets", async ({
  context,
  catalog,
  domain,
}) => {
  const { page, unexpected } = await setupPage(context);
  await registerAndLogin(page);
  const id = await hold(page, catalog.slug);
  await page.goto(`/bookings/${id}`);
  await startQr(page, "Thanh toán ngay");
  const booking = await domain.loadBooking(id);
  const payment = booking.payment!;
  const attempt = payment.attempts[0]!;
  await domain.expire(id);
  await deliverBankPayment(
    bankDelivery(15002, attempt.merchantReference, payment.amount),
  );
  await expect(
    page.getByRole("heading", { name: "Cần hỗ trợ thanh toán" }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByText("Cần hỗ trợ thanh toán", { exact: true }),
  ).toBeVisible();

  await page.goto(`/payment/result?paymentId=${payment.id}&return=success`);
  await expect(
    page.getByText("Cần hỗ trợ thanh toán", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Thanh toán thành công" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("img", { name: "Mã VietQR thanh toán" }),
  ).toHaveCount(0);
  const late = await domain.loadBooking(id);
  expect(late.status).toBe("EXPIRED");
  expect(late.payment?.status).toBe("PENDING");
  expect(await domain.prisma.ticket.count()).toBe(0);
  expect(
    await domain.prisma.paymentProviderTransaction.findFirst(),
  ).toMatchObject({
    status: "LATE_PAYMENT",
    appliedPaymentId: null,
  });
  expect(unexpected).toEqual([]);
});
