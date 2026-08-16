const fs = require('fs');
const path = require('path');
const isOwnerOrSudo = require('../lib/isOwner');

// Fallback so a missing/renamed channelInfo module can never crash the command.
// If your project already exports channelInfo from somewhere, point this at it.
let channelInfo = {};
try {
    ({ channelInfo } = require('../lib/channelInfo'));
} catch (_) {
    // no channelInfo module found — falls back to {} above
}

// Set of emojis to randomly react with
const STATUS_REACTION_EMOJIS = ['🐾', '🇰🇪', '🪑'];

function getRandomReactionEmoji() {
    return STATUS_REACTION_EMOJIS[Math.floor(Math.random() * STATUS_REACTION_EMOJIS.length)];
}

// Path to store auto status configuration
const configPath = path.join(__dirname, '../data/autoStatus.json');

// Initialize config file if it doesn't exist
if (!fs.existsSync(configPath)) {
    fs.writeFileSync(configPath, JSON.stringify({
        enabled: true,
        reactOn: true
    }));
}

// In-memory cache of the config so every status update doesn't hit the disk.
// Reloaded on every write, so it always stays in sync with the file.
let configCache = null;

function loadConfig() {
    if (configCache) return configCache;
    try {
        configCache = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (error) {
        console.error('Error reading auto status config:', error.message);
        configCache = { enabled: false, reactOn: false };
    }
    return configCache;
}

function saveConfig(config) {
    configCache = config;
    fs.writeFileSync(configPath, JSON.stringify(config));
}

async function autoStatusCommand(sock, chatId, msg, args) {
    try {
        const senderId = msg.key.participant || msg.key.remoteJid;
        const isOwner = await isOwnerOrSudo(senderId, sock, chatId);

        if (!msg.key.fromMe && !isOwner) {
            await sock.sendMessage(chatId, {
                text: '❌ This command can only be used by the owner!',
                
            });
            return;
        }

        const config = loadConfig();

        // If no arguments, show current status
        if (!args || args.length === 0) {
            const status = config.enabled ? 'enabled' : 'disabled';
            const reactStatus = config.reactOn ? 'enabled' : 'disabled';
            await sock.sendMessage(chatId, {
                text: `🔄 *Auto Status Settings*\n\n📱 *Auto Status View:* ${status}\n💫 *Status Reactions:* ${reactStatus}\n\n*Commands:*\n.autostatus on - Enable auto status view\n.autostatus off - Disable auto status view\n.autostatus react on - Enable status reactions\n.autostatus react off - Disable status reactions`,
                
            });
            return;
        }

        const command = args[0].toLowerCase();

        if (command === 'on') {
            config.enabled = true;
            saveConfig(config);
            await sock.sendMessage(chatId, {
                text: '✅ Auto status view has been enabled!\nBot will now automatically view all contact statuses.',
                
            });
        } else if (command === 'off') {
            config.enabled = false;
            saveConfig(config);
            await sock.sendMessage(chatId, {
                text: '❌ Auto status view has been disabled!\nBot will no longer automatically view statuses.',
                
            });
        } else if (command === 'react') {
            if (!args[1]) {
                await sock.sendMessage(chatId, {
                    text: '❌ Please specify on/off for reactions!\nUse: .autostatus react on/off',
                    
                });
                return;
            }

            const reactCommand = args[1].toLowerCase();
            if (reactCommand === 'on') {
                config.reactOn = true;
                saveConfig(config);
                await sock.sendMessage(chatId, {
                    text: '💫 Status reactions have been enabled!\nBot will now react to status updates.',
                    ...channelInfo
                });
            } else if (reactCommand === 'off') {
                config.reactOn = false;
                saveConfig(config);
                await sock.sendMessage(chatId, {
                    text: '❌ Status reactions have been disabled!\nBot will no longer react to status updates.',
                    
                });
            } else {
                await sock.sendMessage(chatId, {
                    text: '❌ Invalid reaction command! Use: .autostatus react on/off',
                    
                });
            }
        } else {
            await sock.sendMessage(chatId, {
                text: '❌ Invalid command! Use:\n.autostatus on/off - Enable/disable auto status view\n.autostatus react on/off - Enable/disable status reactions',
                
            });
        }

    } catch (error) {
        console.error('Error in autostatus command:', error);
        await sock.sendMessage(chatId, {
            text: '❌ Error occurred while managing auto status!\n' + error.message,
           
        });
    }
}

// Function to check if auto status is enabled
function isAutoStatusEnabled() {
    return !!loadConfig().enabled;
}

// Function to check if status reactions are enabled
function isStatusReactionEnabled() {
    return !!loadConfig().reactOn;
}

// Function to react to status using proper method — picks a random emoji
// from STATUS_REACTION_EMOJIS every time it's called.
async function reactToStatus(sock, statusKey) {
    if (!isStatusReactionEnabled()) {
        return;
    }

    try {
        const emoji = getRandomReactionEmoji();

        await sock.relayMessage(
            'status@broadcast',
            {
                reactionMessage: {
                    key: {
                        remoteJid: 'status@broadcast',
                        id: statusKey.id,
                        participant: statusKey.participant || statusKey.remoteJid,
                        fromMe: false
                    },
                    text: emoji
                }
            },
            {
                messageId: statusKey.id,
                statusJidList: [statusKey.remoteJid, statusKey.participant || statusKey.remoteJid]
            }
        );
    } catch (error) {
        console.error('❌ Error reacting to status:', error.message);
    }
}

// Reads (marks viewed) and reacts to a single status key immediately,
// with a single retry on rate-limit — no artificial delay anywhere.
async function processStatusKey(sock, key) {
    try {
        await sock.readMessages([key]);
    } catch (err) {
        if (err.message?.includes('rate-overlimit')) {
            console.log('⚠️ Rate limit hit on view, retrying...');
            try {
                await sock.readMessages([key]);
            } catch (retryErr) {
                console.error('❌ Error viewing status after retry:', retryErr.message);
            }
        } else {
            console.error('❌ Error viewing status:', err.message);
        }
    }

    // View and react concurrently is not possible (react depends on the read
    // going through logically), but we don't await any delay — this fires
    // as soon as readMessages resolves.
    await reactToStatus(sock, key);
}

// Function to handle status updates — views & reacts the instant a status
// comes in, no delay before processing.
async function handleStatusUpdate(sock, status) {
    try {
        if (!isAutoStatusEnabled()) {
            return;
        }

        // Handle status from messages.upsert
        if (status.messages && status.messages.length > 0) {
            const msg = status.messages[0];
            if (msg.key && msg.key.remoteJid === 'status@broadcast') {
                await processStatusKey(sock, msg.key);
                return;
            }
        }

        // Handle direct status updates
        if (status.key && status.key.remoteJid === 'status@broadcast') {
            await processStatusKey(sock, status.key);
            return;
        }

        // Handle status in reactions
        if (status.reaction && status.reaction.key.remoteJid === 'status@broadcast') {
            await processStatusKey(sock, status.reaction.key);
            return;
        }

    } catch (error) {
        console.error('❌ Error in auto status view:', error.message);
    }
}

module.exports = {
    autoStatusCommand,
    handleStatusUpdate
};