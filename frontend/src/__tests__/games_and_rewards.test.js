import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(__dirname, '..');

test('Games & Rewards: Chat.jsx lazy-loads all game and reward components', () => {
  const chatSource = fs.readFileSync(path.join(srcDir, 'pages/Chat.jsx'), 'utf8');
  assert.match(chatSource, /lazy\(\(\)\s*=>\s*import\(['"]\.\.\/components\/games\/GameSelectorPanel['"]\)\)/);
  assert.match(chatSource, /lazy\(\(\)\s*=>\s*import\(['"]\.\.\/components\/games\/GameContainer['"]\)\)/);
  assert.match(chatSource, /lazy\(\(\)\s*=>\s*import\(['"]\.\.\/components\/games\/GiftDrawer['"]\)\)/);
  assert.match(chatSource, /lazy\(\(\)\s*=>\s*import\(['"]\.\.\/components\/games\/RewardsInventoryModal['"]\)\)/);
  assert.match(chatSource, /data-chat-theme=\{preferences\.equipped_theme/);
});

test('Games & Rewards: GameContainer lazy-loads all 5 game boards', () => {
  const containerSource = fs.readFileSync(path.join(srcDir, 'components/games/GameContainer.jsx'), 'utf8');
  assert.match(containerSource, /lazy\(\(\)\s*=>\s*import\(['"]\.\/TicTacToeGame['"]\)\)/);
  assert.match(containerSource, /lazy\(\(\)\s*=>\s*import\(['"]\.\/WouldYouRatherGame['"]\)\)/);
  assert.match(containerSource, /lazy\(\(\)\s*=>\s*import\(['"]\.\/WordGuessingGame['"]\)\)/);
  assert.match(containerSource, /lazy\(\(\)\s*=>\s*import\(['"]\.\/RockPaperScissorsGame['"]\)\)/);
  assert.match(containerSource, /lazy\(\(\)\s*=>\s*import\(['"]\.\/KnowMeGame['"]\)\)/);
});

test('Games & Rewards: index.css defines all 7 themes, 5 bubbles, and reduced-motion guards', () => {
  const css = fs.readFileSync(path.join(srcDir, 'index.css'), 'utf8');
  for (const theme of ['midnight_blue', 'rose_pink', 'golden_glass', 'aurora', 'purple_galaxy', 'silver_glass']) {
    assert.ok(css.includes(`[data-chat-theme="${theme}"]`), `Missing CSS theme: ${theme}`);
  }
  for (const bubble of ['golden_bubble', 'glass_bubble', 'gradient_bubble', 'heart_bubble', 'galaxy_bubble']) {
    assert.ok(css.includes(`.chat-bubble-${bubble}`), `Missing CSS bubble: ${bubble}`);
  }
  assert.ok(css.includes('@media (prefers-reduced-motion: reduce)'));
});
