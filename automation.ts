import { appendFileSync, existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import nodemailer from "nodemailer";
import { chromium } from "playwright";

if (existsSync(".env")) {
  loadEnvFile();
}

const writeGithubEnv = (key: string, value: string): void => {
  const envPath = process.env.GITHUB_ENV;
  if (!envPath) return;

  const delimiter = `EOF_${Date.now()}`;
  appendFileSync(
    envPath,
    `${key}<<${delimiter}\n${value}\n${delimiter}\n`,
    "utf8",
  );
};

const sendLocalEmail = async (subject: string, text: string): Promise<void> => {
  const userEmail = process.env.USER_EMAIL;
  const appPassword = process.env.EMAIL_APP_PW;

  if (!userEmail || !appPassword) {
    console.log(
      "Skipping local email: USER_EMAIL or EMAIL_APP_PW is not set.",
    );
    return;
  }

  const transporter = nodemailer.createTransport({
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    auth: {
      user: userEmail,
      pass: appPassword,
    },
  });

  await transporter.sendMail({
    from: `"Nihongo Cafe Automation" <${userEmail}>`,
    to: userEmail,
    subject,
    text,
  });

  console.log(`Notification email sent to ${userEmail}.`);
};

const sendLocalFailureEmail = async (error: unknown): Promise<void> => {
  const errorMessage =
    error instanceof Error ? error.stack || error.message : String(error);

  await sendLocalEmail(
    "❌ Zoom Nihongo Cafe Automation Failed",
    [
      "The Zoom Nihongo Cafe registration automation failed.",
      "",
      "Error details:",
      errorMessage,
    ].join("\n"),
  );
};

const recordSkip = async (reason: string): Promise<void> => {
  console.log(`Skipping registration: ${reason}`);
  writeGithubEnv("SKIPPED", "true");
  writeGithubEnv("SKIP_REASON", reason);

  if (!process.env.GITHUB_ACTIONS && process.env.DRY_RUN !== "true") {
    await sendLocalEmail(
      "ℹ️ Zoom Nihongo Cafe Registration Skipped",
      [
        "No Zoom Nihongo Cafe registration was performed today.",
        "",
        "Reason:",
        reason,
      ].join("\n"),
    ).catch((mailErr) => {
      console.error("Failed to send local skip email:", mailErr);
    });
  }
};

export const isUpcomingWednesdayLastOfMonth = (
  baseDate: Date = new Date(),
): boolean => {
  const today = new Date(baseDate);
  const upcomingWednesday = new Date(today);
  upcomingWednesday.setDate(today.getDate() + 4);

  const currentMonth = upcomingWednesday.getMonth();
  const nextWeekWednesday = new Date(upcomingWednesday);
  nextWeekWednesday.setDate(upcomingWednesday.getDate() + 7);

  return nextWeekWednesday.getMonth() !== currentMonth;
};

const runAutomation = async (): Promise<void> => {
  if (isUpcomingWednesdayLastOfMonth()) {
    await recordSkip(
      "The upcoming Wednesday is the last Wednesday of the month (in-person event day).",
    );
    process.exit(0);
  }

  console.log("Proceeding with registration for the online Zoom event...");

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    timezoneId: "Asia/Tokyo",
    locale: "ja-JP",
  });
  const page = await context.newPage();

  try {
    await page.goto(
      "https://nihongocafeota.wixsite.com/home/application-form",
      {
        waitUntil: "domcontentloaded",
      },
    );

    console.log("Waiting for upcoming events to render...");
    const eventCards = page.locator('li[data-hook="events-card"]');
    await eventCards.first().waitFor({ state: "visible", timeout: 15000 });

    const zoomEventCards = eventCards.filter({ hasText: "ZOOM 日本語カフェ" });
    if ((await zoomEventCards.count()) === 0) {
      const listedEvents = await eventCards.allInnerTexts();
      const formattedEvents = listedEvents
        .map((t) => t.replace(/\s+/g, " ").trim())
        .join("\n");
      await recordSkip(
        `No 'ZOOM 日本語カフェ' event is currently listed (e.g., shifted in-person week or holiday).\n\nCurrently listed event(s):\n${formattedEvents}`,
      );
      return;
    }

    console.log("Selecting the first Zoom event...");

    // Find the first event card containing 'ZOOM 日本語カフェ' and click its registration button
    const zoomEventCard = zoomEventCards.first();

    await zoomEventCard.getByRole("link", { name: "参加申込" }).click();

    console.log("Clicked registration for the Zoom event.");

    // Wait for SPA navigation to the event detail page (/events/...)
    await page.waitForURL(/\/events\//, { timeout: 15000 });
    await page.waitForLoadState("domcontentloaded");

    // Extract event date (e.g., "11月04日(水)")
    const eventDateText = await page
      .locator("text=/\\d{1,2}月\\d{1,2}日/")
      .first()
      .textContent();

    console.log(`Event Date: ${eventDateText?.trim()}`);

    // Wait for either the registration button or the closed-registration notice to render
    const detailRegisterButton = page
      .locator("main")
      .getByRole("link", { name: "参加申込" })
      .or(page.locator("main").getByRole("button", { name: "参加申込" }))
      .first();
    const closedRegistrationNotice = page
      .locator('[data-hook="closed-registration"]')
      .first();

    await detailRegisterButton
      .or(closedRegistrationNotice)
      .waitFor({ state: "visible", timeout: 15000 });

    if (await closedRegistrationNotice.isVisible()) {
      const noticeText = (await closedRegistrationNotice.innerText()).trim();
      throw new Error(`Registration is currently closed: ${noticeText}`);
    }

    // Dismiss cookie consent banner if visible (it can overlap the top 参加申込 button)
    const cookieAgreeButton = page
      .getByRole("button", { name: /同意する|Agree/i })
      .first();
    if (await cookieAgreeButton.isVisible().catch(() => false)) {
      await cookieAgreeButton.click().catch(() => {});
      await page.waitForTimeout(500);
    }

    // 受付開始後に表示される「参加申込」ボタンをクリックしてフォーム画面へ移動
    console.log("Navigating to the application form...");
    await detailRegisterButton.click();

    // Ensure we have transitioned to the form with a robust retry loop for slow hydration/loads
    let formLoaded = false;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        console.log(
          `Verifying form header is displayed (Attempt ${attempt}/3)...`,
        );
        await page
          .locator("text=/Please fill up the form|必要情報をご入力ください/")
          .first()
          .waitFor({
            state: "visible",
            timeout: 10000,
          });
        formLoaded = true;
        break;
      } catch (err) {
        if (attempt === 3) throw err;
        console.log(
          "Form not visible yet, retrying click on 参加申込 if still present...",
        );
        if (await detailRegisterButton.isVisible().catch(() => false)) {
          await detailRegisterButton.click().catch(() => {});
        }
        await page.waitForTimeout(2000);
      }
    }

    if (formLoaded) {
      console.log("Successfully reached the registration form stage.");
    }

    // フォーム画面の読み込み待機 (Wait specifically for #firstName input)
    console.log("Waiting for form inputs to render...");
    await page.waitForSelector("#firstName", {
      state: "visible",
      timeout: 15000,
    });
    console.log("Successfully reached the registration form.");

    // Fill inputs cleanly using locators ensuring React state picks up the values
    console.log("Filling form fields...");
    await page.locator("#firstName").click();
    await page.locator("#firstName").fill(process.env.USER_FIRST_NAME || "");

    await page.locator("#lastName").click();
    await page.locator("#lastName").fill(process.env.USER_LAST_NAME || "");

    await page.locator("#email").click();
    await page.locator("#email").fill(process.env.USER_EMAIL || "");

    console.log("Form fields filled successfully.");

    // Verify that the fields have been successfully filled
    const firstNameValue = await page.inputValue("#firstName");
    const lastNameValue = await page.inputValue("#lastName");
    const emailValue = await page.inputValue("#email");

    console.log("Verifying input values...");
    if (
      firstNameValue !== process.env.USER_FIRST_NAME ||
      lastNameValue !== process.env.USER_LAST_NAME ||
      emailValue !== process.env.USER_EMAIL
    ) {
      throw new Error(
        "Form validation failed: Input fields do not match environment variables.",
      );
    }
    console.log("All required fields verified successfully.");

    // Ensure the "いいえ no" (No) checkbox for Ota-ku residency is checked
    console.log("Checking 'No' for Ota-ku residency...");

    const noCheckbox = page
      .locator('[role="checkbox"], [role="radio"], label')
      .filter({ hasText: /いいえ/i })
      .first();

    await noCheckbox.waitFor({ state: "visible", timeout: 15000 });
    const isChecked = await noCheckbox.getAttribute("aria-checked");
    if (isChecked !== "true") {
      await noCheckbox.click();
      console.log("'No' checkbox clicked.");
    } else {
      console.log("'No' checkbox is already checked.");
    }

    // --- STEP 1: Click Next / Form Button ---
    console.log("Verifying the form button is present...");
    const formButton = page
      .locator('button[data-hook="form-button"]')
      .or(page.getByRole("button", { name: /次へ|送信|Submit|Next/i }));
    await formButton.waitFor({ state: "visible" });
    console.log("Form button successfully found.");

    await page.waitForTimeout(500);
    await formButton.click({ force: true });
    console.log("Step 1 form action completed successfully!");

    // --- STEP 2: Event Policy Agreement ---
    console.log("Handling event policy agreement step...");

    // Wait for the policy checkbox to appear on the next screen
    const policyCheckbox = page.locator(
      'span[role="checkbox"][aria-label*="次に同意します"]',
    );
    await policyCheckbox.waitFor({ state: "visible", timeout: 10000 });

    const isPolicyChecked = await policyCheckbox.getAttribute("aria-checked");
    if (isPolicyChecked !== "true") {
      await policyCheckbox.click();
      console.log("Policy agreement checkbox checked.");
    }

    // Click the final Submit button (送信 Submit)
    console.log("Locating final submit button...");
    const finalSubmitButton = page
      .locator('button[data-hook="form-button"]')
      .filter({ hasText: /送信|Submit/i });
    await finalSubmitButton.waitFor({ state: "visible" });

    if (process.env.DRY_RUN === "true") {
      await page.screenshot({ path: "dry-run-final.png", fullPage: true });
      console.log(
        "DRY_RUN=true: Stopped right before clicking final Submit button. Screenshot saved to dry-run-final.png.",
      );
      return;
    }

    await page.waitForTimeout(500);
    await finalSubmitButton.click({ force: true });
    console.log("Final registration submitted successfully!");

    await page.waitForTimeout(3000);
    await page.screenshot({ path: "submission-result.png", fullPage: true });
    console.log("Automation executed successfully.");
  } catch (error) {
    console.error("Error during execution:", error);
    await page
      .screenshot({ path: "failure-debug.png", fullPage: true })
      .catch(() => {});
    if (!process.env.GITHUB_ACTIONS && process.env.DRY_RUN !== "true") {
      await sendLocalFailureEmail(error).catch((mailErr) => {
        console.error("Failed to send local failure email:", mailErr);
      });
    }
    process.exit(1);
  } finally {
    await browser.close();
  }
};

// Only execute when run directly as the entrypoint (not when imported by tests)
const isDirectRun =
  process.argv[1]?.endsWith("automation.ts") ||
  process.argv[1]?.endsWith("automation.js");

if (isDirectRun) {
  runAutomation();
}
