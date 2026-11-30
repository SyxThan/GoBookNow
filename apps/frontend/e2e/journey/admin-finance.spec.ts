import { createHmac } from "node:crypto";
import { bankQrEnvironment } from "./bank-qr-fixtures";
import { test, expect } from "./fixtures";

const receivedAmount = 120_000;
const refundAmount = 30_000;
const providerTransactionId = 841025;
const bankReference = "E2E-ADMIN-RECEIPT-841025";
const transferReference = "E2E-MANUAL-TRANSFER-841025";
const evidenceNote = "Đã kiểm tra chứng từ chuyển trả";
const bankRefundQuery = "?source=BANK_TRANSACTION";
const api = () => `${process.env.BACKEND_BASE_URL}/api/v1`;

async function deliverUnmatchedReceipt() {
  const transactionDate = new Date(Date.now() + 7 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 19)
    .replace("T", " ");
  const body = JSON.stringify({
    id: providerTransactionId,
    gateway: "TPBank",
    transactionDate,
    accountNumber: bankQrEnvironment.SEPAY_BANK_QR_ACCOUNT_NUMBER,
    content: "Synthetic incoming browser fixture",
    transferType: "in",
    transferAmount: receivedAmount,
    referenceCode: bankReference,
  });
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const hmac = createHmac("sha256", bankQrEnvironment.SEPAY_BANK_WEBHOOK_SECRET)
    .update(`${timestamp}.${body}`)
    .digest("hex");
  const response = await fetch(`${api()}/webhooks/sepay/bank-transactions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-SePay-Timestamp": timestamp,
      "X-SePay-Signature": `sha256=${hmac}`,
    },
    body,
  });
  expect(response.status).toBe(201);
  expect(await response.json()).toEqual({ success: true });
}

test("Admin records an approved manual bank refund with proof for an unmatched receipt", async ({
  page,
  domain,
  catalog,
}) => {
  expect(catalog.id).toBeTruthy();
  const admin = await domain.operator("ADMIN");
  const adminUser = await domain.prisma.user.findUniqueOrThrow({
    where: { email: admin.email },
    select: { id: true },
  });
  const applicant = await domain.pendingApplication();
  // The harness sets the password on this existing customer without adding a role.
  const customer = await domain.operator("VENDOR", applicant.owner.id);
  await deliverUnmatchedReceipt();
  const receipt =
    await domain.prisma.paymentProviderTransaction.findFirstOrThrow({
      where: {
        provider: "SEPAY",
        providerTransactionId: String(providerTransactionId),
      },
    });
  expect(receipt).toMatchObject({
    status: "UNMATCHED",
    direction: "IN",
    amount: BigInt(receivedAmount),
    appliedPaymentId: null,
  });

  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(admin.email);
  await page.getByLabel("Mật khẩu", { exact: true }).fill(admin.password);
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  await expect(page).toHaveURL(/\/vendor-applications$/);
  const mobileMenu = page.getByRole("button", { name: "Mở điều hướng" });
  if (await mobileMenu.isVisible()) await mobileMenu.click();
  await page
    .getByRole("link", { name: "Đối soát Bank QR", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Đối soát Bank QR" }),
  ).toBeVisible();
  await page
    .getByLabel("Mã giao dịch hoặc mã chuyển khoản")
    .fill(bankReference);
  await page.getByLabel("Trạng thái đối soát").selectOption("UNMATCHED");
  const filteredList = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname === "/api/v1/admin/bank-transactions" &&
      url.searchParams.get("status") === "UNMATCHED" &&
      url.searchParams.get("search") === bankReference
    );
  });
  await page.getByRole("button", { name: "Áp dụng bộ lọc" }).click();
  expect((await filteredList).status()).toBe(200);
  await page.getByRole("link", { name: String(providerTransactionId) }).click();
  await expect(page).toHaveURL(
    new RegExp(`/bank-reconciliation/${receipt.id}$`),
  );
  const details = page.getByRole("region", { name: "Thông tin giao dịch" });
  await expect(details.getByText(bankReference, { exact: true })).toBeVisible();
  await expect(details.getByText("Chưa khớp", { exact: true })).toBeVisible();
  await expect(details.getByText(/TPBank · .*0001/)).toBeVisible();
  await expect(details).not.toContainText(
    bankQrEnvironment.SEPAY_BANK_QR_ACCOUNT_NUMBER,
  );

  await page.getByLabel("Số tiền hoàn (VND)").fill(String(refundAmount));
  await page
    .getByLabel("Lý do hoàn (tùy chọn)")
    .fill("Đã kiểm tra khoản thu chưa ghép");
  await page.getByRole("button", { name: "Tạo yêu cầu hoàn" }).click();
  await expect(
    page.getByText("Đã tạo yêu cầu hoàn tiền để duyệt."),
  ).toBeVisible();
  const created = await domain.prisma.bankRefund.findFirstOrThrow({
    where: { bankTransactionId: receipt.id },
  });
  expect(created).toMatchObject({
    amount: BigInt(refundAmount),
    status: "PENDING",
    approvedAt: null,
    succeededAt: null,
  });
  await page
    .getByRole("link", { name: "Xem yêu cầu hoàn", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Chi tiết hoàn tiền" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Ghi nhận hoàn tiền" }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Duyệt hoàn tiền" }).click();
  await expect(
    page.getByText("Đã duyệt, chờ chuyển tiền", { exact: true }),
  ).toBeVisible();
  expect(
    await domain.prisma.bankRefund.findUniqueOrThrow({
      where: { id: created.id },
    }),
  ).toMatchObject({
    status: "PENDING",
    approvedByUserId: adminUser.id,
    approvedAt: expect.any(Date),
    transferReference: null,
    succeededAt: null,
  });

  const customerLogin = await fetch(`${api()}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Portal": "customer" },
    body: JSON.stringify(customer),
  });
  expect(customerLogin.status).toBe(200);
  const { accessToken } = (await customerLogin.json()) as {
    accessToken: string;
  };
  const denied = await fetch(
    `${api()}/admin/refunds/${created.id}/complete${bankRefundQuery}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
        "X-Portal": "customer",
      },
      body: JSON.stringify({ transferReference: "E2E-UNAUTHORIZED" }),
    },
  );
  expect(denied.status).toBe(403);

  await page.getByLabel("Mã chuyển khoản ngân hàng").fill(transferReference);
  await page.getByLabel("Ghi chú chứng từ (tùy chọn)").fill(evidenceNote);
  await page.getByRole("button", { name: "Ghi nhận hoàn tiền" }).click();
  await expect(page.getByText("Đã hoàn tiền", { exact: true })).toBeVisible();
  await expect(
    page.getByText(transferReference, { exact: true }),
  ).toBeVisible();
  expect(
    await domain.prisma.bankRefund.findUniqueOrThrow({
      where: { id: created.id },
    }),
  ).toMatchObject({
    status: "SUCCEEDED",
    succeededAt: expect.any(Date),
    executedByUserId: adminUser.id,
    transferReference,
    evidenceNote,
  });
  const audit = await domain.prisma.auditLog.findMany({
    where: { entityId: created.id },
    select: { action: true, actorUserId: true, metadata: true },
  });
  expect(audit).toHaveLength(3);
  expect(audit.map(({ action }) => action).sort()).toEqual([
    "BANK_REFUND_REQUESTED",
    "REFUND_APPROVED",
    "REFUND_TRANSFER_RECORDED",
  ]);
  expect(audit.every(({ actorUserId }) => actorUserId === adminUser.id)).toBe(
    true,
  );
  expect(JSON.stringify(audit)).not.toContain(transferReference);
  expect(JSON.stringify(audit)).not.toContain(evidenceNote);
  expect(
    await domain.prisma.paymentProviderTransaction.findUniqueOrThrow({
      where: { id: receipt.id },
    }),
  ).toMatchObject({ status: "UNMATCHED", appliedPaymentId: null });
  expect(await domain.prisma.payment.count()).toBe(0);
  expect(await domain.prisma.ticket.count()).toBe(0);
});
