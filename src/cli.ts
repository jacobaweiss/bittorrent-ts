#!/usr/bin/env node

export function getWelcomeMessage(): string {
  return 'bittorrent-ts CLI ready';
}

function main(): void {
  console.log(getWelcomeMessage());
}

if (require.main === module) {
  main();
}
