const RSSIngestor = require("./ingestors/RSSIngestor");
const XIngestor = require("./ingestors/XIngestor");
const RedditIngestor = require("./ingestors/RedditIngestor");
const { isRedditHostname } = require("./reddit");

class IngestorFactory {
  static getIngestor(url, s3Client, bucketName) {
    let hostname = "";
    try {
      hostname = new URL(url).hostname.toLowerCase();
    } catch {}

    if (isRedditHostname(hostname)) {
      return new RedditIngestor(s3Client, bucketName);
    }

    const normalizedHostname = hostname.replace(/^www\./, "");
    if (
      normalizedHostname === "x.com" ||
      normalizedHostname === "twitter.com"
    ) {
      return new XIngestor(s3Client, bucketName);
    }

    return new RSSIngestor(s3Client, bucketName);
  }
}

module.exports = IngestorFactory;
