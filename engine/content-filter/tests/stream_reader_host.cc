// Reads a streaming response from standard input through the packaged module, in the pieces the
// loader uses, and prints the videos it carries. Usage: stream_reader_host RULES < RESPONSE
#include <array>
#include <cstdio>
#include <cstdlib>
#include <fstream>
#include <iterator>
#include <string>

#include "content_filter.h"

int main(int argc, char** argv) {
  if (argc != 2) return 2;
  std::ifstream file(argv[1], std::ios::binary);
  const std::string rules((std::istreambuf_iterator<char>(file)), {});
  std::string sums(argv[1]);
  sums.replace(sums.rfind(".txt"), 4, ".sha256");
  std::ifstream sum(sums);
  std::string hex;
  sum >> hex;
  if (hex.size() != 64) return 2;
  std::array<uint8_t, 32> digest;
  for (size_t i = 0; i < digest.size(); ++i) {
    digest[i] = static_cast<uint8_t>(std::stoul(hex.substr(i * 2, 2), nullptr, 16));
  }
  auto* filter = vireoplay_content_filter_create(
      reinterpret_cast<const uint8_t*>(rules.data()), rules.size(), digest.data());
  constexpr char url[] = "https://rr1.googlevideo.com/videoplayback?id=o-1&sabr=1&cpn=own&rn=9";
  // Not asked for: the loader would leave this response alone.
  if (!filter || vireoplay_stream_reader_create(filter, url, "feed.shorts", false)) return 1;
  auto* reader = vireoplay_stream_reader_create(filter, url, "ads.read-stream", false);
  if (!reader) return 1;
  static uint8_t piece[64 * 1024];
  while (const size_t size = std::fread(piece, 1, sizeof(piece), stdin)) {
    vireoplay_stream_reader_read(reader, piece, size);
  }
  vireoplay_stream_reader_destroy(reader);
  vireoplay_stream_reader_destroy(nullptr);
  uint8_t out[4096];
  const size_t length = vireoplay_content_filter_stream_videos(filter, out, sizeof(out));
  std::fwrite(out, 1, length, stdout);
  vireoplay_content_filter_destroy(filter);
  return length ? 0 : 1;
}
