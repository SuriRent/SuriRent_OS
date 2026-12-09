function coversDisplay(windowBounds, displayBounds) {
  return windowBounds.x <= displayBounds.x && windowBounds.y <= displayBounds.y &&
    windowBounds.x + windowBounds.width >= displayBounds.x + displayBounds.width &&
    windowBounds.y + windowBounds.height >= displayBounds.y + displayBounds.height;
}

module.exports = { coversDisplay };
