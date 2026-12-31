import assert from "node:assert/strict";
import { mock, test } from "node:test";

import { PermissionFlagsBits, REST, Routes } from "discord.js";

import { registerSlashCommands } from "../src/discord/bot.js";

test("registerSlashCommands registers status, pause, and resume with ManageGuild permissions and DM disabled", async () => {
  const rest = new REST().setToken("fake-token");
  const putMock = mock.method(rest, "put", async () => []);

  try {
    await registerSlashCommands(rest, "client-123", "guild-456");

    assert.equal(putMock.mock.calls.length, 1);
    const [route, options] = putMock.mock.calls[0].arguments;
    assert.equal(route, Routes.applicationGuildCommands("client-123", "guild-456"));

    const body = (options as {
      body: Array<{ name: string; default_member_permissions?: string; dm_permission?: boolean }>;
    }).body;
    assert.deepEqual(
      body.map((cmd) => cmd.name),
      ["status", "pause", "resume"]
    );
    assert.equal(body[0].dm_permission, false);
    assert.equal(body[1].default_member_permissions, String(PermissionFlagsBits.ManageGuild));
    assert.equal(body[1].dm_permission, false);
    assert.equal(body[2].default_member_permissions, String(PermissionFlagsBits.ManageGuild));
    assert.equal(body[2].dm_permission, false);
  } finally {
    mock.restoreAll();
  }
});

test("registerSlashCommands registers commands globally when guildId is not set", async () => {
  const rest = new REST().setToken("fake-token");
  const putMock = mock.method(rest, "put", async () => []);

  try {
    await registerSlashCommands(rest, "client-123", undefined);

    const [route, options] = putMock.mock.calls[0].arguments;
    assert.equal(route, Routes.applicationCommands("client-123"));
    const body = (options as { body: Array<{ name: string }> }).body;
    assert.deepEqual(
      body.map((cmd) => cmd.name),
      ["status", "pause", "resume"]
    );
  } finally {
    mock.restoreAll();
  }
});
