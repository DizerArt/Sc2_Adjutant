import { describe, expect, it } from "vitest";
import { previewBridge } from "../../fixtures/preview-bridge.js";

describe("isolated browser preview", () => {
  it("uses a separate synthetic profile per page", async () => {
    const bridge = previewBridge();
    const [item] = (await bridge.listMatches()).items;
    expect(item.match.opponentId).toBe((await bridge.listOpponents()).opponents[0].id);
    const request = { matchId: item.match.id };
    expect((await bridge.getMatchDetails(request)).details?.mapName).toEqual(item.match.map);
    await bridge.toggleMatchFavorite(request);
    expect((await bridge.listMatches()).items[0].match.favorite).toBe(!item.match.favorite);
    expect((await previewBridge().listMatches()).items[0].match.favorite).toBe(item.match.favorite);
  });

  it("never enables external services or file access", async () => {
    const bridge = previewBridge();
    const { settings } = await bridge.saveSettings({ language: "en", voice: { enabled: true }, externalSourcesEnabled: true });
    expect(settings).toMatchObject({ language: "en", voice: { enabled: false }, externalSourcesEnabled: false });
    expect((await previewBridge().getSettings()).settings.language).toBe("ru");
    await expect(bridge.revealReplay({ matchId: "m1", replayPath: "test.SC2Replay" })).rejects.toThrow("replay_missing");
    await expect(bridge.openLocalStorage()).rejects.toThrow("desktop");
  });
});
