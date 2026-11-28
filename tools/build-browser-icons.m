#import <Cocoa/Cocoa.h>

int main(void) { @autoreleasepool {
    NSImage *art = [[NSImage alloc] initWithContentsOfFile:@"Assets/Yi.png"];
    NSBitmapImageRep *bitmap = [[NSBitmapImageRep alloc] initWithData:art.TIFFRepresentation];
    if (!bitmap) return 1;
    NSBitmapImageRep *mask = [[NSBitmapImageRep alloc] initWithBitmapDataPlanes:NULL pixelsWide:bitmap.pixelsWide pixelsHigh:bitmap.pixelsHigh bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES isPlanar:NO colorSpaceName:NSDeviceRGBColorSpace bytesPerRow:0 bitsPerPixel:0];
    NSInteger minX = bitmap.pixelsWide, minY = bitmap.pixelsHigh, maxX = 0, maxY = 0;
    for (NSInteger y = 0; y < bitmap.pixelsHigh; y++) for (NSInteger x = 0; x < bitmap.pixelsWide; x++) {
        NSColor *color = [[bitmap colorAtX:x y:y] colorUsingColorSpace:NSColorSpace.deviceRGBColorSpace];
        CGFloat alpha = color.alphaComponent * (1 - MAX(color.redComponent, MAX(color.greenComponent, color.blueComponent)));
        [mask setColor:[NSColor colorWithDeviceRed:0 green:0 blue:0 alpha:alpha] atX:x y:y];
        if (alpha > .15) {
            minX = MIN(minX, x); maxX = MAX(maxX, x); minY = MIN(minY, y); maxY = MAX(maxY, y);
        }
    }
    if (maxX <= minX || maxY <= minY) return 1;
    NSImage *source = [[NSImage alloc] initWithSize:NSMakeSize(bitmap.pixelsWide, bitmap.pixelsHigh)];
    [source addRepresentation:mask];
    NSRect crop = NSMakeRect(minX, bitmap.pixelsHigh - maxY - 1, maxX - minX + 1, maxY - minY + 1);
    for (NSNumber *value in @[@16, @24, @32, @36, @48, @64]) {
        NSInteger size = value.integerValue;
        NSBitmapImageRep *output = [[NSBitmapImageRep alloc] initWithBitmapDataPlanes:NULL pixelsWide:size pixelsHigh:size bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES isPlanar:NO colorSpaceName:NSDeviceRGBColorSpace bytesPerRow:0 bitsPerPixel:0];
        CGFloat scale = (size - 1.0) / MAX(crop.size.width, crop.size.height);
        NSSize drawn = NSMakeSize(crop.size.width * scale, crop.size.height * scale);
        [NSGraphicsContext saveGraphicsState];
        [NSGraphicsContext setCurrentContext:[NSGraphicsContext graphicsContextWithBitmapImageRep:output]];
        NSGraphicsContext.currentContext.imageInterpolation = NSImageInterpolationHigh;
        [source drawInRect:NSMakeRect((size-drawn.width)/2, (size-drawn.height)/2, drawn.width, drawn.height) fromRect:crop operation:NSCompositingOperationSourceOver fraction:1];
        [NSGraphicsContext restoreGraphicsState];
        NSData *png = [output representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
        if (![png writeToFile:[NSString stringWithFormat:@"BrowserExtension/toolbar%ld.png", (long)size] atomically:YES]) return 1;
    }
    return 0;
} }
