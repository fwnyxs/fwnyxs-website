import { timingSafeEqual } from "node:crypto";

const allowedTags = new Set(["Release", "Activity", "Announcement"]);

function respond(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "application/json; charset=utf-8"
    }
  });
}

function secretsMatch(received, expected) {
  const receivedBytes = Buffer.from(received);
  const expectedBytes = Buffer.from(expected);
  return receivedBytes.length === expectedBytes.length &&
    timingSafeEqual(receivedBytes, expectedBytes);
}

function normalizePosts(posts) {
  if (!Array.isArray(posts) || posts.length > 100) {
    throw new Error("Send a list of no more than 100 news posts.");
  }

  return posts.map((post, index) => {
    if (!post || typeof post !== "object") {
      throw new Error(`Post ${index + 1} is invalid.`);
    }

    const date = typeof post.date === "string" ? post.date : "";
    const dateValue = new Date(`${date}T00:00:00.000Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        Number.isNaN(dateValue.getTime()) ||
        dateValue.toISOString().slice(0, 10) !== date) {
      throw new Error(`Post ${index + 1} needs a valid date.`);
    }

    if (!allowedTags.has(post.tag)) {
      throw new Error(`Post ${index + 1} has an invalid tag.`);
    }

    const title = typeof post.title === "string" ? post.title.trim() : "";
    const text = typeof post.text === "string" ? post.text.trim() : "";
    const link = typeof post.link === "string" ? post.link.trim() : "";

    if (!title || title.length > 90) {
      throw new Error(`Post ${index + 1} needs a title of 1–90 characters.`);
    }
    if (text.length > 400) {
      throw new Error(`Post ${index + 1} text is longer than 400 characters.`);
    }
    if (link.length > 2048 || (link &&
        !/^https?:\/\//i.test(link) &&
        !link.startsWith("#") &&
        !/^\/(?!\/)/.test(link))) {
      throw new Error(`Post ${index + 1} has an unsupported link.`);
    }
    if (typeof post.pinned !== "boolean") {
      throw new Error(`Post ${index + 1} has an invalid pinned setting.`);
    }

    return {
      date,
      tag: post.tag,
      title,
      text,
      link,
      pinned: post.pinned,
      slug: title.toLowerCase().normalize("NFKD")
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
    };
  });
}

export default async function publishNews(request) {
  if (request.method !== "POST") {
    return respond(405, { error: "Use POST to publish news." });
  }

  const repository = process.env.NEWS_GITHUB_REPOSITORY || "";
  const branch = process.env.NEWS_GITHUB_BRANCH || "main";
  const token = process.env.GITHUB_TOKEN || "";
  const publishSecret = process.env.NEWS_EDITOR_SECRET || "";
  const allowedOrigin = process.env.NEWS_EDITOR_ALLOWED_ORIGIN || "";
  const repositoryMatch = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(repository);

  const missingSettings = [];
  if (!repositoryMatch) missingSettings.push("NEWS_GITHUB_REPOSITORY (owner/repository)");
  if (!token) missingSettings.push("GITHUB_TOKEN");
  if (!publishSecret) missingSettings.push("NEWS_EDITOR_SECRET");
  if (!allowedOrigin) missingSettings.push("NEWS_EDITOR_ALLOWED_ORIGIN");
  if (missingSettings.length) {
    return respond(500, {
      error: `Online publishing is missing Netlify settings: ${missingSettings.join(", ")}.`
    });
  }

  if (request.headers.get("origin") !== allowedOrigin) {
    return respond(403, { error: "Publishing is only allowed from the configured site." });
  }

  const authorization = request.headers.get("authorization") || "";
  const suppliedSecret = authorization.startsWith("Bearer ")
    ? authorization.slice(7)
    : "";
  if (!secretsMatch(suppliedSecret, publishSecret)) {
    return respond(401, { error: "The publishing key is incorrect." });
  }

  if (!(request.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) {
    return respond(415, { error: "Send the news data as JSON." });
  }

  const rawBody = await request.text();
  if (Buffer.byteLength(rawBody, "utf8") > 65536) {
    return respond(413, { error: "The news data is too large to publish." });
  }

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return respond(400, { error: "The request body is not valid JSON." });
  }

  let posts;
  try {
    posts = normalizePosts(payload?.posts);
  } catch (error) {
    return respond(400, { error: error.message });
  }

  const [, owner, repo] = repositoryMatch;
  const apiUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/news.json?ref=${encodeURIComponent(branch)}`;
  const githubHeaders = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "User-Agent": "fwnyxs-news-manager",
    "X-GitHub-Api-Version": "2022-11-28"
  };

  let currentResponse;
  try {
    currentResponse = await fetch(apiUrl, { headers: githubHeaders });
  } catch (error) {
    console.error("Could not reach GitHub while reading news.json:", error);
    return respond(502, { error: "Could not connect to GitHub. Try again shortly." });
  }

  if (!currentResponse.ok) {
    console.error("GitHub could not read news.json:", currentResponse.status);
    return respond(502, {
      error: `GitHub could not read news.json (HTTP ${currentResponse.status}). Check the repository, branch, and token permissions.`
    });
  }

  let currentFile;
  try {
    currentFile = await currentResponse.json();
  } catch (error) {
    console.error("GitHub returned invalid file metadata:", error);
    return respond(502, { error: "GitHub returned invalid news.json metadata." });
  }

  if (typeof currentFile.sha !== "string") {
    return respond(502, { error: "GitHub did not return a file revision for news.json." });
  }

  const content = Buffer.from(`${JSON.stringify(posts, null, 2)}\n`, "utf8").toString("base64");
  let updateResponse;
  try {
    updateResponse = await fetch(apiUrl, {
      method: "PUT",
      headers: { ...githubHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        message: "Update news.json from news manager",
        content,
        sha: currentFile.sha,
        branch
      })
    });
  } catch (error) {
    console.error("Could not reach GitHub while publishing news.json:", error);
    return respond(502, { error: "Could not connect to GitHub. Try again shortly." });
  }

  if (!updateResponse.ok) {
    console.error("GitHub could not update news.json:", updateResponse.status);
    return respond(502, {
      error: `GitHub could not update news.json (HTTP ${updateResponse.status}). Check token write access and branch protection.`
    });
  }

  return respond(200, {
    ok: true,
    message: "news.json was committed. Netlify will deploy the update."
  });
}
