import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { detectLocale, t } from "./i18n.ts";

describe("detectLocale", () => {
  test("follows LC_ALL -> LC_MESSAGES -> LANG -> runtime locale -> en precedence", () => {
    assert.equal(
      detectLocale(
        { LC_ALL: "zh_CN.UTF-8", LC_MESSAGES: "en_US.UTF-8", LANG: "en_US.UTF-8" },
        "en-US",
      ),
      "zh",
    );
    assert.equal(
      detectLocale(
        { LC_ALL: "en_US.UTF-8", LC_MESSAGES: "zh_CN.UTF-8", LANG: "zh_CN.UTF-8" },
        "zh-CN",
      ),
      "en",
    );
    assert.equal(
      detectLocale(
        { LC_ALL: "C", LC_MESSAGES: "zh_CN.UTF-8", LANG: "zh_CN.UTF-8" },
        "zh-CN",
      ),
      "en",
    );
    assert.equal(
      detectLocale(
        { LC_ALL: "", LC_MESSAGES: "zh_TW.UTF-8", LANG: "en_US.UTF-8" },
        "en-US",
      ),
      "zh",
    );
    assert.equal(
      detectLocale(
        { LC_ALL: "  ", LC_MESSAGES: "", LANG: "zh-Hans" },
        "en-US",
      ),
      "zh",
    );
    assert.equal(
      detectLocale({ LANG: "POSIX" }, "zh-CN"),
      "en",
    );
  });

  test("falls back to runtime Intl locale when POSIX env vars are unset", () => {
    assert.equal(detectLocale({}, "zh-CN"), "zh");
    assert.equal(detectLocale({}, "zh-Hant-TW"), "zh");
    assert.equal(detectLocale({}, "ZH"), "zh");
    assert.equal(detectLocale({}, "en-US"), "en");
    assert.equal(detectLocale({}, "ja-JP"), "en");
    assert.equal(detectLocale({}, ""), "en");
  });

  test("returns complete English and Chinese dictionaries", () => {
    assert.equal(t("en").ui.badges.active, "Active");
    assert.equal(t("zh").ui.badges.active, "活跃");
    assert.equal(t("en").ui.recordCount(1), "1 record");
    assert.equal(t("en").ui.recordCount(3), "3 records");
    assert.equal(t("zh").ui.recordCount(3), "3 条记录");
  });
});
