# PUBG Tracker Bot

This TypeScript Discord bot tracks PUBG matches and publishes team summaries, player statistics and match timelines.

## 🚀 Key Features

### 🎯 Advanced Match Analysis
- **Real-time Match Monitoring** - Automatic detection and processing of new matches
- **Special event timeline** - Key uses, care package pickups and flares across the lobby, with the player, time and location
- **Player timelines** - Kills, knocks, deaths, revives and special events

### 🎮 Discord Integration
- **Slash Commands** - Easy-to-use Discord commands for bot management
- **Rich Embeds** - Beautiful, detailed match summaries with color-coded performance
- **Automatic Analysis** - Seamless integration with match monitoring for instant insights

## Match maps

The bot uses the [pubg-ts 3.0.1](https://www.npmjs.com/package/@j03fr0st/pubg-ts/v/3.0.1) asset catalog for map dimensions and display names.

Automatic summaries and `/processmatch` attach a PNG when the bot has Attach Files permission and telemetry contains usable locations. The image stays with the first embed. Unsupported maps or rendering errors leave the text summary available.

The dashed arrow estimates each transport aircraft's route from the first and last usable samples. The heatmap counts the first recorded parachute landing per account before phase two, including bots when present. Yellow indicates scattered landings and red indicates clusters. The cyan dots, green diamonds and red crosses show the monitored team's drops, kills at victim locations and deaths. Gold squares mark landed care packages.

Each squad member's colour in the legend matches their movement trail. Lines connect recorded positions and restart after a new parachute landing. White rings show the target safe zone for each recorded phase. Larger rings carry phase numbers and the latest ring has a thicker outline. A 1 km grid with column and row labels matches the grid references shown in the special event timeline.

[Example on Erangel with simulated events](docs/match-map-example.png)

The ten backgrounds in `assets/maps` are 1024-pixel JPEG conversions of the labelled low-resolution maps from [PUBG API Assets](https://github.com/pubg/api-assets/tree/32b13b51128b8d8909ae5e77f3b833e01230b24d/Assets/Maps). Run the bot from the project root so it can find them. The Docker image includes these backgrounds and the legend font.

### Optional squad replay

Set `MATCH_REPLAY_ENABLED=true` to attach a 49-second H.264 replay as a follow-up message after the match embeds. Rendering delays delivery and runs one match at a time. Busy, incomplete or unsupported matches, encoder failures, timeouts after three minutes and replay videos over 10 MiB fall back to the PNG overview. Up to four players are supported.

The main camera zooms in at aircraft exit, compresses quiet looting intervals, slows down for combat and rotations, and crossfades smoothly into the completed match overview at the end. Living lobby opponents appear as health-filled dots, knocked players flash yellow, and fallen players remain marked until they redeploy. Health updates include opponent healing. Close threats show team colors, knocked status, vehicle badges and non-overlapping distance callouts. Animated bullet tracers render for gunfire (including nearby third-party fights), and throwable impacts appear at the first recorded damage time and victim position. Throws without matching damage show a label at the thrower. Care packages transition from parachute to landed crate, and red/black zones plus a translucent blue-zone boundary tint appear alongside the safe zone. The sidebar tracks live squad HP, knocked/out states, vehicles, armor tiers and primary weapons, while the bottom bar marks knocks, kills, revives and eliminations along the timeline. All ten supported maps use 4096-pixel `assets/maps/<name>-detail.jpg` backgrounds (regenerable via `node scripts/fetch-detail-maps.mjs`).

Docker includes the renderer dependencies. Local runs need Python 3.11+ with Pillow, NumPy and SciPy, FFmpeg with libx264 on PATH and DejaVu Sans Bold on Linux. The bot uses temporary files for encoding and removes them after rendering.

## 🎮 Discord Commands

The bot supports the following slash commands:

- `/add playername:YourPlayerName` - Add a PUBG player to monitoring list
- `/remove playername:YourPlayerName` - Remove a player from monitoring
- `/list` - Display all currently monitored players
- `/removelastmatch` - Remove the last processed match from tracking

### How Automatic Analysis Works

1. **Add Players**: Use `/add` command to start monitoring players
2. **Automatic Detection**: Bot detects new matches for monitored players
3. **Telemetry Analysis**: Comprehensive analysis runs automatically on new matches
4. **Discord Results**: Detailed analysis embeds sent to Discord automatically

## 📋 Prerequisites

Before you begin, ensure you have the following:
- Node.js (v16 or higher)
- npm (Node Package Manager)
- MongoDB database
- Discord bot token and application
- PUBG Developer API key
- Docker and Docker Compose (optional, for containerized deployment)

## 🛠️ Installation

1. Clone the repository:
```bash
git clone https://github.com/yourusername/pubg-tracker-bot.git
cd pubg-tracker-bot
```

2. Install dependencies:
```bash
npm install
```

3. Build the project:
```bash
npm run build
```

## ⚙️ Configuration

### Environment Variables

Create a `.env` file in the root directory with the following variables:

```env
DISCORD_TOKEN=your_discord_bot_token
DISCORD_CLIENT_ID=your_discord_client_id
DISCORD_CHANNEL_ID=your_discord_channel_id
PUBG_API_KEY=your_pubg_api_key
PUBG_API_URL=https://api.pubg.com/shards/
DEFAULT_SHARD=steam
MONGODB_URI=your_mongodb_connection_string
```

**⚠️ Security Note**: Never commit your `.env` file or sensitive credentials to version control.

#### Required Keys and Setup

- **Discord Bot Setup**:
  1. Go to [Discord Developer Portal](https://discord.com/developers/applications)
  2. Create a new application and bot, copy the token and client ID
  3. Enable necessary bot permissions (Send Messages, Read Message History, Use Slash Commands)
  4. Use the OAuth2 URL generator to invite the bot to your server
- **Discord Channel ID**:
  1. Enable Developer Mode in Discord (User Settings > Advanced)
  2. Right-click the desired channel and select "Copy ID"
- **PUBG API Key**:
  1. Visit [PUBG Developer Portal](https://developer.pubg.com/)
  2. Create an account and generate an API key
  3. Select the appropriate platform shard (e.g., 'steam')

## 🚀 Running the Bot

### Development Mode
```bash
npm run dev
```

### Production Mode
```bash
npm start
```

### Docker Deployment (Recommended)

1. Build and start the container:
```bash
docker-compose up --build
```

2. Run in detached mode:
```bash
docker-compose up --build -d
```

3. Stop the container:
```bash
docker-compose down
```

#### Using Docker Directly

1. Build the Docker image:
```bash
docker build -t pubg-tracker-bot .
```

2. Run the container:
```bash
docker run -d --name pubg-tracker-bot \
  -e DISCORD_TOKEN=your_discord_bot_token \
  -e DISCORD_CLIENT_ID=your_discord_client_id \
  -e DISCORD_CHANNEL_ID=your_discord_channel_id \
  -e PUBG_API_KEY=your_pubg_api_key \
  -e PUBG_API_URL=https://api.pubg.com/shards/ \
  -e DEFAULT_SHARD=steam \
  -e MONGODB_URI=your_mongodb_connection_string \
  --restart unless-stopped \
  pubg-tracker-bot
```

### Viewing Logs

```bash
# Using Docker Compose
docker-compose logs -f

# Using Docker directly
docker logs -f pubg-tracker-bot
```

## 📁 Project Structure

```
pubg-tracker-bot/
├── src/
│   ├── config/               # Configuration files
│   ├── constants/            # Application constants and mappings
│   ├── data/                 # Data models and repositories
│   │   ├── models/           # MongoDB data models
│   │   └── repositories/     # Data access layer
│   ├── services/             # Core business logic
│   │   ├── analyzers/        # Specialized analysis services
│   │   ├── discord-bot.service.ts        # Discord integration
│   │   ├── match-monitor.service.ts      # Match monitoring
│   │   ├── pubg-api.service.ts          # PUBG API client
│   │   ├── pubg-storage.service.ts      # Database operations
│   │   └── telemetry-analyzer.service.ts # Match analysis engine
│   ├── types/                # TypeScript type definitions
│   ├── utils/                # Utility functions and helpers
│   └── index.ts              # Main entry point
├── test/                     # Test files
│   ├── integration/          # Integration tests
│   └── unit/                 # Unit tests
├── docker-compose.yml        # Docker Compose configuration
├── Dockerfile               # Docker build configuration
├── package.json             # Project dependencies and scripts
└── tsconfig.json            # TypeScript configuration
```

## 🔧 Key Dependencies

- **discord.js** (v14.16.3) - Discord bot framework with slash command support
- **typescript** (v5.6.3) - Programming language with strong typing
- **jest** (v29.7.0) - Testing framework for unit and integration tests
- **nodemon** (v3.1.7) - Development auto-reload for faster iteration

## 🧪 Testing

The project includes comprehensive testing with both unit and integration tests following best practices:

```bash
# Run unit tests
npm test

# Run integration tests  
npm run test:integration

# Run tests in watch mode
npm run test:watch

# Run formatting/import checks and typechecking
npm run check:all
```

The PostgreSQL integration suite writes records to a dedicated test database. Set `TEST_DATABASE_URL` to its connection string and apply migrations to that database first. The suite is reported as skipped locally when this variable is absent. CI requires it.

### Testing Guidelines
- **Unit Tests**: Follow Arrange-Act-Assert convention
- **Integration Tests**: Use Given-When-Then approach
- **Coverage**: Aim for comprehensive test coverage of core functionality
- **Test Data**: Use realistic PUBG match data for accurate testing

## 📈 Analysis Output Examples

### Telemetry cache

The bot stores raw events as gzip-compressed JSON batches in PostgreSQL. Existing uncompressed arrays remain readable. No database migration is required. Older bot versions cannot read the compressed format and may need to download telemetry again after a rollback.

### Match Summary Response
When a new match is detected, the bot automatically sends detailed analysis including:

1. **Overview Embed** - Match details, team performance, combat summary
2. **Player Performance** - Individual stats with kill/knock details and 2D replay links

## 🚀 Versioning and Releases

This project uses automated semantic versioning with GitHub Actions for CI/CD:

```bash
# Create patch release (bug fixes)
npm run release:patch

# Create minor release (new features)  
npm run release:minor

# Create major release (breaking changes)
npm run release:major
```

### Docker Images
Production-ready Docker images are automatically built and published:

```bash
# Latest stable release
docker pull your-username/pubg-tracker-bot:latest

# Specific version
docker pull your-username/pubg-tracker-bot:v1.2.0

# Development builds
docker pull your-username/pubg-tracker-bot:dev
```

For detailed release information, see [VERSIONING.md](VERSIONING.md).

## 📚 Additional Documentation

- **[Development Roadmap](DEVELOPMENT_ROADMAP.md)** - Planned features and implementation timeline
- **[Telemetry Analyzer Guide](TELEMETRY_ANALYZER_GUIDE.md)** - Detailed analysis system documentation
- **[Telemetry Analyzer Summary](TELEMETRY_ANALYZER_SUMMARY.md)** - Implementation overview and capabilities
- **[Docker Guide](DOCKER_GUIDE.md)** - Comprehensive Docker deployment instructions
- **[Versioning Guide](VERSIONING.md)** - Release process and version management

## 🎯 Usage Best Practices

### For Optimal Analysis Results
1. **Monitor Active Players** - Add players who play regularly for consistent data
2. **Analyze Recent Matches** - PUBG telemetry data expires after ~14 days
3. **Include Full Teams** - Add all squad members for accurate team coordination analysis
4. **Review Regularly** - Check analysis results weekly for consistent improvement tracking

## 🤝 Contributing

We welcome contributions to improve the PUBG Tracker Bot! Here's how to get started:

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/amazing-feature`)
3. Follow the TypeScript coding standards defined in `.cursorrules`
4. Write comprehensive tests for new features
5. Commit your changes (`git commit -m 'Add amazing feature'`)
6. Push to the branch (`git push origin feature/amazing-feature`)
7. Open a Pull Request

### Development Guidelines
- Follow existing TypeScript patterns and naming conventions
- Implement unit tests for all new services and functions
- Add integration tests for new Discord commands or API endpoints
- Update documentation for new features
- Ensure all tests pass before submitting PR

## 📄 License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

## 🆘 Support & Troubleshooting

### Common Issues
- **Bot Not Responding**: Check Discord token and permissions
- **No Match Data**: Verify PUBG API key and player names
- **Database Errors**: Ensure MongoDB connection string is correct
- **Analysis Not Working**: Check that telemetry URLs are accessible

### Getting Help
1. Check existing issues in the GitHub repository
2. Review the documentation files for detailed guides
3. Create a new issue with:
   - Detailed description of the problem
   - Relevant logs and error messages
   - Environment details (Node.js version, OS, etc.)
   - Steps to reproduce the issue

## 🔒 Security

- **Environment Variables**: Never commit `.env` files or sensitive credentials
- **Production Deployment**: Use Docker secrets or secure environment variable management
- **API Keys**: Regularly rotate PUBG API keys and Discord tokens
- **Updates**: Keep dependencies updated to patch security vulnerabilities
- **Access Control**: Limit Discord bot permissions to only what's necessary
