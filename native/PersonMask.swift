// person-mask <image> <out.raw>   (build: swiftc -O -o native/person-mask native/PersonMask.swift)
// Writes Apple Vision's person matte for the image as raw 8-bit grey (255 = person) and prints "width height".
import Foundation
import Vision
import CoreVideo

let args = CommandLine.arguments
func fail(_ message: String, _ code: Int32) -> Never {
  FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
  exit(code)
}
guard args.count >= 3 else { fail("usage: person-mask <image> <out.raw>", 2) }

let request = VNGeneratePersonSegmentationRequest()
request.qualityLevel = .accurate
request.outputPixelFormat = kCVPixelFormatType_OneComponent8
let handler = VNImageRequestHandler(url: URL(fileURLWithPath: args[1]), options: [:])
do {
  try handler.perform([request])
} catch {
  fail("Vision failed: \(error.localizedDescription)", 1)
}
guard let buffer = request.results?.first?.pixelBuffer else { fail("Vision returned no matte", 3) }
CVPixelBufferLockBaseAddress(buffer, .readOnly)
defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
let width = CVPixelBufferGetWidth(buffer), height = CVPixelBufferGetHeight(buffer)
let stride = CVPixelBufferGetBytesPerRow(buffer)
guard let base = CVPixelBufferGetBaseAddress(buffer) else { fail("Vision matte has no pixels", 3) }
var out = Data(capacity: width * height)
for y in 0..<height {
  out.append(Data(bytes: base.advanced(by: y * stride), count: width))
}
do {
  try out.write(to: URL(fileURLWithPath: args[2]))
} catch {
  fail("Could not write \(args[2]): \(error.localizedDescription)", 4)
}
print("\(width) \(height)")
