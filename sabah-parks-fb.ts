import { appendFileSync, existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import nodemailer from "nodemailer";
import { chromium } from "playwright";

loadEnvFile();

const DEFAULT_FB_URL = "https://www.facebook.com/SbhParks";

const BOOKING_KEYWORDS = [
  "booking",
  "reservation",
  "reservations",
  "quota",
  "slot",
  "slots",
  "open",
  "opened",
  "opening",
  "tempahan",
  "dibuka",
  "permohonan",
];

const LOCATION_KEYWORDS = [
  "panalaban",
  "panabalan",
  "kinabalu",
  "hostel",
  "climb",
  "climbing",
];

export interface AnnouncementMatch {
  index: number;
  postText: string;
  matchedKeywords: string[];
}

/**
 * Checks whether a Facebook post announces next-year booking dates for Panalaban Hostel / Mount Kinabalu.
 */
export const matchBookingAnnouncement = (
  postText: string,
  targetYear: number,
  index = 0,
): AnnouncementMatch | null => {
  const normalized = postText.toLowerCase();
  const yearStr = String(targetYear);

  if (!normalized.includes(yearStr)) {
    return null;
  }

  const hasLocation = LOCATION_KEYWORDS.some((kw) => normalized.includes(kw));
  if (!hasLocation) {
    return null;
  }

  const matchedBooking = BOOKING_KEYWORDS.filter((kw) =>
    normalized.includes(kw),
  );
  if (matchedBooking.length === 0) {
    return null;
  }

  const matchedLocation = LOCATION_KEYWORDS.filter((kw) =>
    normalized.includes(kw),
  );

  return {
    index,
    postText: postText.trim(),
    matchedKeywords: [yearStr, ...matchedLocation, ...matchedBooking],
  };
};

/**
 * Filters a list of extracted posts and returns all matching booking announcements.
 */
export const findBookingAnnouncements = (
  posts: string[],
  targetYear: number,
): AnnouncementMatch[] => {
  const matches: AnnouncementMatch[] = [];
  for (let i = 0; i < posts.length; i++) {
    const post = posts[i];
    if (!post) continue;
    const match = matchBookingAnnouncement(post, targetYear, i);
    if (match) {
      matches.push(match);
    }
  }
  return matches;
};

const writeGithubOutput = (key: string, value: string): void => {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;

  const delimiter = `EOF_${Date.now()}`;
  appendFileSync(
    outputPath,
    `${key}<<${delimiter}\n${value}\n${delimiter}\n`,
    "utf8",
  );
};

const sendLocalEmail = async (
  fbUrl: string,
  summary: string,
  screenshotPath: string,
): Promise<void> => {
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

  const attachments = existsSync(screenshotPath)
    ? [{ filename: screenshotPath, path: screenshotPath }]
    : [];

  await transporter.sendMail({
    from: `"Sabah Parks Monitor" <${userEmail}>`,
    to: userEmail,
    subject: "🏔️ Sabah Parks Panalaban Hostel Booking Announcement Detected!",
    text: [
      "A booking announcement for Panalaban Hostel / Mount Kinabalu was detected on Sabah Parks' Facebook page!",
      "",
      `Page: ${fbUrl}`,
      "Reservation site: https://reservation.sabahparks.org.my/",
      "",
      "Matched Post(s):",
      summary,
    ].join("\n"),
    attachments,
  });

  console.log(`Email alert sent to ${userEmail}.`);
};

const runCheck = async (): Promise<void> => {
  const fbUrl = process.env.SABAH_PARKS_FB_URL || DEFAULT_FB_URL;
  const targetYear = process.env.TARGET_YEAR
    ? Number(process.env.TARGET_YEAR)
    : new Date().getFullYear() + 1;
  const scrollSteps = process.env.SCROLL_STEPS
    ? Number(process.env.SCROLL_STEPS)
    : 3;

  if (Number.isNaN(targetYear)) {
    throw new Error(`Invalid TARGET_YEAR: ${process.env.TARGET_YEAR}`);
  }

  console.log(
    `Checking ${fbUrl} for ${targetYear} Panalaban Hostel booking announcements...`,
  );

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    locale: "en-US",
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  });

  // Optional: Load authenticated Facebook cookies (exported JSON array) to bypass login walls
  if (process.env.FB_COOKIES_JSON) {
    const cookies = JSON.parse(process.env.FB_COOKIES_JSON);
    await context.addCookies(cookies);
    console.log("Loaded Facebook session cookies from FB_COOKIES_JSON.");
  }

  const page = await context.newPage();

  try {
    await page.goto(fbUrl, {
      waitUntil: "domcontentloaded",
      timeout: 30000,
    });

    // Give client-side feed rendering a moment to populate
    await page.waitForTimeout(4000);

    // Dismiss Facebook's login/cookie popup if a close button is visible
    const closeButton = page
      .locator('div[role="dialog"] [aria-label="Close"]')
      .or(page.locator('button[aria-label="Close"]'))
      .first();
    if (await closeButton.isVisible().catch(() => false)) {
      await closeButton.click().catch(() => {});
      await page.waitForTimeout(1000);
    }

    // Scroll down to load posts
    for (let i = 0; i < scrollSteps; i++) {
      await page.mouse.wheel(0, 1400);
      await page.waitForTimeout(2000);
    }

    // Dismiss any login modal that appeared during scrolling before taking screenshots
    if (await closeButton.isVisible().catch(() => false)) {
      await closeButton.click().catch(() => {});
      await page.waitForTimeout(1000);
    }

    // Remove any remaining un-dismissable login modal overlay so screenshots show the post cleanly
    await page.evaluate(() => {
      for (const dialog of document.querySelectorAll('div[role="dialog"]')) {
        dialog.remove();
      }
    });

    await page.screenshot({ path: "sabah-parks-fb.png", fullPage: false });

    // Select only top-level posts (exclude nested comment role="article" elements)
    const articles = page.locator(
      'div[role="article"]:not(div[role="article"] div[role="article"])',
    );
    const articleCount = await articles.count();
    const posts: string[] = [];

    for (let i = 0; i < articleCount; i++) {
      const text = (await articles.nth(i).innerText()).trim();
      posts.push(text);
    }

    const nonEmptyPosts = posts.filter((text) => text.length > 0);
    console.log(`Extracted ${nonEmptyPosts.length} post(s) from the page.`);

    if (nonEmptyPosts.length === 0) {
      const bodyText = (await page.locator("body").innerText()).trim();
      const lowerBody = bodyText.toLowerCase();
      if (
        lowerBody.includes("log in") ||
        lowerBody.includes("you must log in to continue")
      ) {
        throw new Error(
          "Facebook blocked public feed access with a login wall. Set FB_COOKIES_JSON to use an authenticated session.",
        );
      }
      throw new Error(
        "No posts were extracted from the Facebook page. Check sabah-parks-fb.png.",
      );
    }

    let matches = findBookingAnnouncements(posts, targetYear);

    const testPostIndexEnv = process.env.TEST_POST_INDEX;
    if (matches.length === 0 && testPostIndexEnv) {
      const nonEmptyIndices = posts
        .map((text, idx) => (text.length > 0 ? idx : -1))
        .filter((idx) => idx !== -1);
      const targetIdx =
        testPostIndexEnv === "last"
          ? nonEmptyIndices[nonEmptyIndices.length - 1]
          : nonEmptyIndices[Number(testPostIndexEnv)];

      if (targetIdx !== undefined && posts[targetIdx]) {
        console.log(
          `TEST_POST_INDEX=${testPostIndexEnv} active: selecting post #${targetIdx}.`,
        );
        matches = [
          {
            index: targetIdx,
            postText: posts[targetIdx],
            matchedKeywords: ["TEST_MODE"],
          },
        ];
      }
    }

    if (matches.length > 0) {
      console.log(
        `FOUND ${matches.length} matching announcement(s) for ${targetYear}!`,
      );

      // Capture a dedicated screenshot of the first matched announcement post
      const firstMatch = matches[0];
      if (firstMatch) {
        const matchedArticle = articles.nth(firstMatch.index);
        await matchedArticle.scrollIntoViewIfNeeded();
        await matchedArticle.screenshot({ path: "sabah-parks-match.png" });
        console.log("Saved screenshot of matched post to sabah-parks-match.png.");
      }

      const summary = matches
        .map(
          (m, idx) =>
            `--- Match ${idx + 1} (keywords: ${m.matchedKeywords.join(", ")}) ---\n${m.postText}`,
        )
        .join("\n\n");

      console.log(summary);
      writeGithubOutput("ANNOUNCEMENT_FOUND", "true");
      writeGithubOutput("MATCH_SUMMARY", summary);

      if (!process.env.GITHUB_ACTIONS) {
        await sendLocalEmail(fbUrl, summary, "sabah-parks-match.png");
      }
    } else {
      console.log(
        `No ${targetYear} Panalaban Hostel booking announcement found yet.`,
      );
      writeGithubOutput("ANNOUNCEMENT_FOUND", "false");
    }
  } finally {
    await browser.close();
  }
};

// Only execute when run directly as the entrypoint (not when imported by tests)
const isDirectRun =
  process.argv[1]?.endsWith("sabah-parks-fb.ts") ||
  process.argv[1]?.endsWith("sabah-parks-fb.js");

if (isDirectRun) {
  runCheck().catch((error: unknown) => {
    console.error("Error checking Sabah Parks Facebook page:", error);
    process.exit(1);
  });
}
