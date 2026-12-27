import { InstanceDto } from '@api/dto/instance.dto';
import { Options, Quoted, SendAudioDto, SendMediaDto, SendTextDto } from '@api/dto/sendMessage.dto';
import { ChatwootSendError, describeChatwootSendError } from '@api/integrations/channel/whatsapp/chatwoot-send-error';
import { ChatwootDto } from '@api/integrations/chatbot/chatwoot/dto/chatwoot.dto';
import { postgresClient } from '@api/integrations/chatbot/chatwoot/libs/postgres.client';
import { chatwootImport } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-import-helper';
import { groupContent, groupSender } from '@api/integrations/chatbot/chatwoot/utils/group-sender';
import { isButtonType } from '@api/integrations/chatbot/chatwoot/utils/received-buttons';
import { phoneJid, prepareHistoryContacts } from '@api/integrations/chatbot/chatwoot/utils/history-contact';
import { allowRichMessage, receivedContent } from '@api/integrations/chatbot/chatwoot/utils/received-content';
import { PrismaRepository } from '@api/repository/repository.service';
import { CacheService } from '@api/services/cache.service';
import { WAMonitoringService } from '@api/services/monitor.service';
import { ExternalMessageAttributes, externalOriginAttributes, OutboundOrigin } from '@api/types/message-origin';
import { Events } from '@api/types/wa.types';
import { Chatwoot, ConfigService, Database, HttpServer } from '@config/env.config';
import { Logger } from '@config/logger.config';
import ChatwootClient, { ChatwootAPIConfig, contact, conversation, generic_id, inbox } from '@figuro/chatwoot-sdk';
import { request as chatwootRequest } from '@figuro/chatwoot-sdk/dist/core/request';
import {
  Chatwoot as ChatwootModel,
  Contact as ContactModel,
  Message as MessageModel,
  MessageOrigin,
} from '@prisma/client';
import i18next from '@utils/i18n';
import { sendTelemetry } from '@utils/sendTelemetry';
import axios from 'axios';
import { getContentType, normalizeMessageContent, WAMessage, WAMessageContent, WAMessageKey } from 'baileys';
import { createHash } from 'crypto';
import dayjs from 'dayjs';
import FormData from 'form-data';
import { Jimp, JimpMime } from 'jimp';
import Long from 'long';
import mimeTypes from 'mime-types';
import path from 'path';
import { Readable } from 'stream';

import { isReactionRemoval } from '../utils/reaction-removal';

interface ChatwootMessage {
  accountId?: string;
  messageId?: number;
  inboxId?: number;
  conversationId?: number;
  contactInboxSourceId?: string;
  isRead?: boolean;
}

export type HistoryImportStatus =
  | { stage: 'received'; messages: number; chats: number; contacts: number; progress?: number }
  | { stage: 'saved'; imported: number; retained: number; progress?: number }
  | { stage: 'failed' };

export class ChatwootService {
  // A single socket owner handles all sends for one instance, across webhook handlers.
  private static readonly inFlightOutbound = new Set<string>();
  private readonly logger = new Logger('ChatwootService');

  // Lock polling delay
  private readonly LOCK_POLLING_DELAY_MS = 300; // Delay between lock status checks

  private provider: any;

  constructor(
    private readonly waMonitor: WAMonitoringService,
    private readonly configService: ConfigService,
    private readonly prismaRepository: PrismaRepository,
    private readonly cache: CacheService,
  ) {}

  private pgClient = postgresClient.getChatwootConnection();

  private async getProvider(instance: InstanceDto): Promise<ChatwootModel | null> {
    const cacheKey = `${instance.instanceName}:getProvider`;
    if (await this.cache.has(cacheKey)) {
      const provider = (await this.cache.get(cacheKey)) as ChatwootModel;

      return provider;
    }

    const provider = await this.waMonitor.waInstances[instance.instanceName]?.findChatwoot();

    if (!provider) {
      this.logger.warn('provider not found');
      return null;
    }

    this.cache.set(cacheKey, provider);

    return provider;
  }

  private async clientCw(instance: InstanceDto) {
    const provider = await this.getProvider(instance);

    if (!provider) {
      this.logger.error('provider not found');
      return null;
    }

    this.provider = provider;

    const client = new ChatwootClient({
      config: this.getClientCwConfig(),
    });

    return client;
  }

  public getClientCwConfig(provider: ChatwootModel = this.provider): ChatwootAPIConfig & {
    nameInbox: string;
    mergeBrazilContacts: boolean;
  } {
    return {
      basePath: provider.url,
      with_credentials: true,
      credentials: 'include',
      token: provider.token,
      nameInbox: provider.nameInbox,
      mergeBrazilContacts: provider.mergeBrazilContacts,
    };
  }

  public getCache() {
    return this.cache;
  }

  public async create(instance: InstanceDto, data: ChatwootDto) {
    await this.waMonitor.waInstances[instance.instanceName].setChatwoot(data);

    if (data.autoCreate) {
      this.logger.log('Auto create chatwoot instance');
      const urlServer = this.configService.get<HttpServer>('SERVER').URL;

      await this.initInstanceChatwoot(
        instance,
        data.nameInbox ?? instance.instanceName.split('-cwId-')[0],
        `${urlServer}/chatwoot/webhook/${encodeURIComponent(instance.instanceName)}`,
        true,
        data.number,
        data.organization,
        data.logo,
      );
    }
    return data;
  }

  public async find(instance: InstanceDto): Promise<ChatwootDto> {
    try {
      return await this.waMonitor.waInstances[instance.instanceName].findChatwoot();
    } catch {
      this.logger.error('chatwoot not found');
      return { enabled: null, url: '' };
    }
  }

  public async getContact(instance: InstanceDto, id: number) {
    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    if (!id) {
      this.logger.warn('id is required');
      return null;
    }

    const contact = await client.contact.getContactable({
      accountId: this.provider.accountId,
      id,
    });

    if (!contact) {
      this.logger.warn('contact not found');
      return null;
    }

    return contact;
  }

  public async initInstanceChatwoot(
    instance: InstanceDto,
    inboxName: string,
    webhookUrl: string,
    qrcode: boolean,
    number: string,
    organization?: string,
    logo?: string,
  ) {
    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    const findInbox: any = await client.inboxes.list({
      accountId: this.provider.accountId,
    });

    const checkDuplicate = findInbox.payload.map((inbox) => inbox.name).includes(inboxName);

    let inboxId: number;

    this.logger.log('Creating chatwoot inbox');
    if (!checkDuplicate) {
      const data = {
        type: 'api',
        webhook_url: webhookUrl,
      };

      const inbox = await client.inboxes.create({
        accountId: this.provider.accountId,
        data: {
          name: inboxName,
          channel: data as any,
        },
      });

      if (!inbox) {
        this.logger.warn('inbox not found');
        return null;
      }

      inboxId = inbox.id;
    } else {
      const inbox = findInbox.payload.find((inbox) => inbox.name === inboxName);

      if (!inbox) {
        this.logger.warn('inbox not found');
        return null;
      }

      inboxId = inbox.id;
    }
    this.logger.log(`Inbox created - inboxId: ${inboxId}`);

    if (!this.configService.get<Chatwoot>('CHATWOOT').BOT_CONTACT) {
      this.logger.log('Chatwoot bot contact is disabled');

      return true;
    }

    this.logger.log('Creating chatwoot bot contact');
    const contact =
      (await this.findContact(instance, '123456')) ||
      ((await this.createContact(
        instance,
        '123456',
        inboxId,
        false,
        organization ? organization : 'EvolutionAPI',
        logo ? logo : 'https://evolution-api.com/files/evolution-api-favicon.png',
      )) as any);

    if (!contact) {
      this.logger.warn('contact not found');
      return null;
    }

    const contactId = contact.id || contact.payload.contact.id;
    this.logger.log(`Contact created - contactId: ${contactId}`);

    if (qrcode) {
      this.logger.log('QR code enabled');
      const data = {
        contact_id: contactId.toString(),
        inbox_id: inboxId.toString(),
      };

      const conversation = await client.conversations.create({
        accountId: this.provider.accountId,
        data,
      });

      if (!conversation) {
        this.logger.warn('conversation not found');
        return null;
      }

      let contentMsg = 'init';

      if (number) {
        contentMsg = `init:${number}`;
      }

      const message = await client.messages.create({
        accountId: this.provider.accountId,
        conversationId: conversation.id,
        data: {
          content: contentMsg,
          message_type: 'outgoing',
        },
      });

      if (!message) {
        this.logger.warn('conversation not found');
        return null;
      }
      this.logger.log('Init message sent');
    }

    return true;
  }

  public async createContact(
    instance: InstanceDto,
    phoneNumber: string,
    inboxId: number,
    isGroup: boolean,
    name?: string,
    avatar_url?: string,
    jid?: string,
  ) {
    try {
      const client = await this.clientCw(instance);

      if (!client) {
        this.logger.warn('client not found');
        return null;
      }

      let data: any = {};
      if (!isGroup) {
        data = {
          inbox_id: inboxId,
          name: name || phoneNumber,
          identifier: jid,
          avatar_url: avatar_url,
        };

        if ((jid && jid.includes('@')) || !jid) {
          data['phone_number'] = `+${phoneNumber}`;
        }
      } else {
        data = {
          inbox_id: inboxId,
          name: name || phoneNumber,
          identifier: phoneNumber,
          avatar_url: avatar_url,
        };
      }

      const contact = await client.contacts.create({
        accountId: this.provider.accountId,
        data,
      });

      if (!contact) {
        this.logger.warn('contact not found');
        return null;
      }

      const findContact = await this.findContact(instance, phoneNumber);

      const contactId = findContact?.id;

      await this.addLabelToContact(this.provider.nameInbox, contactId);

      return contact;
    } catch (error) {
      if ((error.status === 422 || error.response?.status === 422) && jid) {
        this.logger.warn(`Contact with identifier ${jid} creation failed (422). Checking if it already exists...`);
        const existingContact = await this.findContactByIdentifier(instance, jid);
        if (existingContact) {
          const contactId = existingContact.id;
          await this.addLabelToContact(this.provider.nameInbox, contactId);
          return existingContact;
        }
      }

      this.logger.error('Error creating contact');
      console.log(error);
      return null;
    }
  }

  public async updateContact(instance: InstanceDto, id: number, data: any) {
    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    if (!id) {
      this.logger.warn('id is required');
      return null;
    }

    try {
      const contact = await client.contacts.update({
        accountId: this.provider.accountId,
        id,
        data,
      });

      return contact;
    } catch {
      return null;
    }
  }

  public async addLabelToContact(nameInbox: string, contactId: number) {
    try {
      const uri = this.configService.get<Chatwoot>('CHATWOOT').IMPORT.DATABASE.CONNECTION.URI;

      if (!uri) return false;

      const sqlTags = `SELECT id, taggings_count FROM tags WHERE name = $1 LIMIT 1`;
      const tagData = (await this.pgClient.query(sqlTags, [nameInbox]))?.rows[0];
      let tagId = tagData?.id;
      const taggingsCount = tagData?.taggings_count || 0;

      const sqlTag = `INSERT INTO tags (name, taggings_count) 
                      VALUES ($1, $2) 
                      ON CONFLICT (name) 
                      DO UPDATE SET taggings_count = tags.taggings_count + 1 
                      RETURNING id`;

      tagId = (await this.pgClient.query(sqlTag, [nameInbox, taggingsCount + 1]))?.rows[0]?.id;

      const sqlCheckTagging = `SELECT 1 FROM taggings 
                               WHERE tag_id = $1 AND taggable_type = 'Contact' AND taggable_id = $2 AND context = 'labels' LIMIT 1`;

      const taggingExists = (await this.pgClient.query(sqlCheckTagging, [tagId, contactId]))?.rowCount > 0;

      if (!taggingExists) {
        const sqlInsertLabel = `INSERT INTO taggings (tag_id, taggable_type, taggable_id, context, created_at) 
                                VALUES ($1, 'Contact', $2, 'labels', NOW())`;

        await this.pgClient.query(sqlInsertLabel, [tagId, contactId]);
      }

      return true;
    } catch {
      return false;
    }
  }

  public async findContactByIdentifier(instance: InstanceDto, identifier: string) {
    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    // Direct search by query (q) - most common way to search by identifier/email/phone
    const contact = (await (client as any).get('contacts/search', {
      params: {
        q: identifier,
        sort: 'name',
      },
    })) as any;

    if (contact && contact.data && contact.data.payload && contact.data.payload.length > 0) {
      return contact.data.payload[0];
    }

    // Fallback for older API versions or different response structures
    if (contact && contact.payload && contact.payload.length > 0) {
      return contact.payload[0];
    }

    // Try search by attribute
    const contactByAttr = (await (client as any).post('contacts/filter', {
      payload: [
        {
          attribute_key: 'identifier',
          filter_operator: 'equal_to',
          values: [identifier],
          query_operator: null,
        },
      ],
    })) as any;

    if (contactByAttr && contactByAttr.payload && contactByAttr.payload.length > 0) {
      return contactByAttr.payload[0];
    }

    // Check inside data property if using axios interceptors wrapper
    if (contactByAttr && contactByAttr.data && contactByAttr.data.payload && contactByAttr.data.payload.length > 0) {
      return contactByAttr.data.payload[0];
    }

    return null;
  }

  public async findContact(instance: InstanceDto, phoneNumber: string) {
    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    let query: any;
    const isGroup = phoneNumber.includes('@g.us');

    if (!isGroup) {
      query = `+${phoneNumber}`;
    } else {
      query = phoneNumber;
    }

    let contact: any;

    if (isGroup) {
      contact = await client.contacts.search({
        accountId: this.provider.accountId,
        q: query,
      });
    } else {
      contact = await chatwootRequest(this.getClientCwConfig(), {
        method: 'POST',
        url: `/api/v1/accounts/${this.provider.accountId}/contacts/filter`,
        body: {
          payload: this.getFilterPayload(query),
        },
      });
    }

    if (!contact && contact?.payload?.length === 0) {
      this.logger.warn('contact not found');
      return null;
    }

    if (!isGroup) {
      return contact.payload.length > 1 ? this.findContactInContactList(contact.payload, query) : contact.payload[0];
    } else {
      return contact.payload.find((contact) => contact.identifier === query);
    }
  }

  private async mergeContacts(baseId: number, mergeId: number) {
    try {
      const contact = await chatwootRequest(this.getClientCwConfig(), {
        method: 'POST',
        url: `/api/v1/accounts/${this.provider.accountId}/actions/contact_merge`,
        body: {
          base_contact_id: baseId,
          mergee_contact_id: mergeId,
        },
      });

      return contact;
    } catch {
      this.logger.error('Error merging contacts');
      return null;
    }
  }

  private async mergeBrazilianContacts(contacts: any[]) {
    try {
      const contact = await chatwootRequest(this.getClientCwConfig(), {
        method: 'POST',
        url: `/api/v1/accounts/${this.provider.accountId}/actions/contact_merge`,
        body: {
          base_contact_id: contacts.find((contact) => contact.phone_number.length === 14)?.id,
          mergee_contact_id: contacts.find((contact) => contact.phone_number.length === 13)?.id,
        },
      });

      return contact;
    } catch {
      this.logger.error('Error merging contacts');
      return null;
    }
  }

  private findContactInContactList(contacts: any[], query: string) {
    const phoneNumbers = this.getNumbers(query);
    const searchableFields = this.getSearchableFields();

    // eslint-disable-next-line prettier/prettier
    if (contacts.length === 2 && this.getClientCwConfig().mergeBrazilContacts && query.startsWith('+55')) {
      const contact = this.mergeBrazilianContacts(contacts);
      if (contact) {
        return contact;
      }
    }

    const phone = phoneNumbers.reduce(
      (savedNumber, number) => (number.length > savedNumber.length ? number : savedNumber),
      '',
    );

    const contact_with9 = contacts.find((contact) => contact.phone_number === phone);
    if (contact_with9) {
      return contact_with9;
    }

    for (const contact of contacts) {
      for (const field of searchableFields) {
        if (contact[field] && phoneNumbers.includes(contact[field])) {
          return contact;
        }
      }
    }

    return null;
  }

  private getNumbers(query: string) {
    const numbers = [];
    numbers.push(query);

    if (query.startsWith('+55') && query.length === 14) {
      const withoutNine = query.slice(0, 5) + query.slice(6);
      numbers.push(withoutNine);
    } else if (query.startsWith('+55') && query.length === 13) {
      const withNine = query.slice(0, 5) + '9' + query.slice(5);
      numbers.push(withNine);
    }

    return numbers;
  }

  private getSearchableFields() {
    return ['phone_number'];
  }

  private getFilterPayload(query: string) {
    const filterPayload = [];

    const numbers = this.getNumbers(query);
    const fieldsToSearch = this.getSearchableFields();

    fieldsToSearch.forEach((field, index1) => {
      numbers.forEach((number, index2) => {
        const queryOperator = fieldsToSearch.length - 1 === index1 && numbers.length - 1 === index2 ? null : 'OR';
        filterPayload.push({
          attribute_key: field,
          filter_operator: 'equal_to',
          values: [number.replace('+', '')],
          query_operator: queryOperator,
        });
      });
    });

    return filterPayload;
  }

  private async resolveChatJid(instance: InstanceDto, key: WAMessageKey): Promise<string | null> {
    const directPhone = phoneJid(key.remoteJid);
    if (directPhone) return directPhone;
    const lid = key.remoteJid;
    if (!lid?.endsWith('@lid')) return lid ?? null;
    const alternatePhone = phoneJid(key.remoteJidAlt);
    if (alternatePhone) return alternatePhone;

    const channel = this.waMonitor.waInstances[instance.instanceName];
    const mappedPhone = phoneJid(await channel.client.signalRepository.lidMapping.getPNForLID(lid));
    if (mappedPhone) return mappedPhone;

    const knownMessage = await this.prismaRepository.message.findFirst({
      where: {
        Instance: { name: instance.instanceName },
        OR: [
          {
            AND: [
              { key: { path: ['remoteJid'], equals: lid } },
              { key: { path: ['remoteJidAlt'], string_ends_with: '@s.whatsapp.net' } },
            ],
          },
          {
            AND: [
              { key: { path: ['remoteJidAlt'], equals: lid } },
              { key: { path: ['remoteJid'], string_ends_with: '@s.whatsapp.net' } },
            ],
          },
        ],
      },
      select: { key: true },
      orderBy: { messageTimestamp: 'desc' },
    });
    const knownKey = knownMessage?.key;
    if (!knownKey || typeof knownKey !== 'object' || Array.isArray(knownKey)) return null;
    return phoneJid(knownKey.remoteJid === lid ? knownKey.remoteJidAlt : knownKey.remoteJid);
  }

  public async createConversation(instance: InstanceDto, body: any) {
    const isGroup = body.key.remoteJid.endsWith('@g.us');
    const phoneNumber = await this.resolveChatJid(instance, body.key);
    if (!phoneNumber) {
      this.logger.warn({
        event: 'chatwoot.identity.pending',
        instanceName: instance.instanceName,
        messageId: body.key.id,
      });
      return null;
    }
    const remoteJid = phoneNumber;
    const cacheKey = `${instance.instanceName}:createConversation-${remoteJid}`;
    const lockKey = `${instance.instanceName}:lock:createConversation-${remoteJid}`;
    const maxWaitTime = 5000; // 5 seconds
    const client = await this.clientCw(instance);
    if (!client) return null;

    try {
      // Processa atualização de contatos já criados @lid
      if (phoneNumber && remoteJid && !isGroup) {
        const contact = await this.findContact(instance, phoneNumber.split('@')[0]);
        if (contact && contact.identifier !== phoneNumber) {
          this.logger.verbose(
            `Identifier needs update: (contact.identifier: ${contact.identifier}, phoneNumber: ${phoneNumber}, body.key.remoteJidAlt: ${remoteJid}`,
          );
          const updateContact = await this.updateContact(instance, contact.id, {
            identifier: phoneNumber,
            phone_number: `+${phoneNumber.split('@')[0]}`,
          });

          if (updateContact === null) {
            const baseContact = await this.findContact(instance, phoneNumber.split('@')[0]);
            if (baseContact) {
              await this.mergeContacts(baseContact.id, contact.id);
              this.logger.verbose(
                `Merge contacts: (${baseContact.id}) ${baseContact.phone_number} and (${contact.id}) ${contact.phone_number}`,
              );
            }
          }
        }
      }
      this.logger.verbose(`--- Start createConversation ---`);
      this.logger.verbose(`Instance: ${JSON.stringify(instance)}`);

      // If it already exists in the cache, return conversationId
      if (await this.cache.has(cacheKey)) {
        const conversationId = (await this.cache.get(cacheKey)) as number;
        this.logger.verbose(`Found conversation to: ${phoneNumber}, conversation ID: ${conversationId}`);
        let conversationExists: any;
        try {
          conversationExists = await client.conversations.get({
            accountId: this.provider.accountId,
            conversationId: conversationId,
          });
          this.logger.verbose(
            `Conversation exists: ID: ${conversationExists.id} - Name: ${conversationExists.meta.sender.name} - Identifier: ${conversationExists.meta.sender.identifier}`,
          );
        } catch (error) {
          this.logger.error(`Error getting conversation: ${error}`);
          conversationExists = false;
        }
        if (!conversationExists) {
          this.logger.verbose('Conversation does not exist, re-calling createConversation');
          this.cache.delete(cacheKey);
          return await this.createConversation(instance, body);
        }
        return conversationId;
      }

      // If lock already exists, wait until release or timeout
      if (await this.cache.has(lockKey)) {
        this.logger.verbose(`Operação de criação já em andamento para ${remoteJid}, aguardando resultado...`);
        const start = Date.now();
        while (await this.cache.has(lockKey)) {
          if (Date.now() - start > maxWaitTime) {
            this.logger.warn(`Timeout aguardando lock para ${remoteJid}`);
            break;
          }
          await new Promise((res) => setTimeout(res, this.LOCK_POLLING_DELAY_MS));
          if (await this.cache.has(cacheKey)) {
            const conversationId = (await this.cache.get(cacheKey)) as number;
            this.logger.verbose(`Resolves creation of: ${remoteJid}, conversation ID: ${conversationId}`);
            return conversationId;
          }
        }
      }

      // Adquire lock
      await this.cache.set(lockKey, true, 30);
      this.logger.verbose(`Bloqueio adquirido para: ${lockKey}`);

      try {
        /*
        Double check after lock
        Utilizei uma nova verificação para evitar que outra thread execute entre o terminio do while e o set lock
        */
        if (await this.cache.has(cacheKey)) {
          return (await this.cache.get(cacheKey)) as number;
        }

        const chatId = isGroup ? remoteJid : phoneNumber.split('@')[0].split(':')[0];
        let nameContact = !body.key.fromMe ? body.pushName : chatId;
        const filterInbox = await this.getInbox(instance);
        if (!filterInbox) return null;

        if (isGroup) {
          this.logger.verbose(`Processing group conversation`);
          const group = await this.waMonitor.waInstances[instance.instanceName].client.groupMetadata(chatId);
          this.logger.verbose(`Group metadata: JID:${group.JID} - Subject:${group?.subject || group?.Name}`);

          nameContact = `${group.subject} (GROUP)`;
          const participant = groupSender(body.key, body.pushName);
          if (participant.number && participant.jid) {
            const picture = await this.waMonitor.waInstances[instance.instanceName].profilePicture(participant.number);
            const contact = await this.findContact(instance, participant.number);
            if (!contact) {
              await this.createContact(instance, participant.number, filterInbox.id, false, body.pushName,
                picture?.profilePictureUrl || null, participant.jid);
            } else if (!contact.name || contact.name === chatId) {
              await this.updateContact(instance, contact.id, { name: body.pushName, avatar_url: picture?.profilePictureUrl || null });
            }
          }
        }

        const picture_url = await this.waMonitor.waInstances[instance.instanceName].profilePicture(chatId);
        this.logger.verbose(`Contact profile picture URL: ${JSON.stringify(picture_url)}`);

        this.logger.verbose(`Searching contact for: ${chatId}`);
        let contact = await this.findContact(instance, chatId);

        if (contact) {
          this.logger.verbose(`Found contact: ID:${contact.id} - Name:${contact.name}`);
          if (!body.key.fromMe) {
            const waProfilePictureFile =
              picture_url?.profilePictureUrl?.split('#')[0].split('?')[0].split('/').pop() || '';
            const chatwootProfilePictureFile = contact?.thumbnail?.split('#')[0].split('?')[0].split('/').pop() || '';
            const pictureNeedsUpdate = waProfilePictureFile !== chatwootProfilePictureFile;
            const nameNeedsUpdate = !contact.name || contact.name === chatId;
            this.logger.verbose(`Picture needs update: ${pictureNeedsUpdate}`);
            this.logger.verbose(`Name needs update: ${nameNeedsUpdate}`);
            if (pictureNeedsUpdate || nameNeedsUpdate) {
              contact = await this.updateContact(instance, contact.id, {
                ...(nameNeedsUpdate && { name: nameContact }),
                ...(waProfilePictureFile === '' && { avatar: null }),
                ...(pictureNeedsUpdate && { avatar_url: picture_url?.profilePictureUrl }),
              });
            }
          }
        } else {
          contact = await this.createContact(
            instance,
            chatId,
            filterInbox.id,
            isGroup,
            nameContact,
            picture_url.profilePictureUrl || null,
            phoneNumber,
          );
        }

        if (!contact) {
          this.logger.warn(`Contact not created or found`);
          return null;
        }

        const contactId = contact?.payload?.id || contact?.payload?.contact?.id || contact?.id;
        this.logger.verbose(`Contact ID: ${contactId}`);

        const contactConversations = (await client.contacts.listConversations({
          accountId: this.provider.accountId,
          id: contactId,
        })) as any;

        if (!contactConversations || !contactConversations.payload) {
          this.logger.error(`No conversations found or payload is undefined`);
          return null;
        }

        let inboxConversation = contactConversations.payload.find(
          (conversation) => conversation.inbox_id == filterInbox.id,
        );
        if (inboxConversation) {
          if (this.provider.reopenConversation) {
            this.logger.verbose(
              `Found conversation in reopenConversation mode: ID: ${inboxConversation.id} - Name: ${inboxConversation.meta.sender.name} - Identifier: ${inboxConversation.meta.sender.identifier}`,
            );
            if (inboxConversation && this.provider.conversationPending && inboxConversation.status !== 'open') {
              await client.conversations.toggleStatus({
                accountId: this.provider.accountId,
                conversationId: inboxConversation.id,
                data: {
                  status: 'pending',
                },
              });
            }
          } else {
            inboxConversation = contactConversations.payload.find(
              (conversation) =>
                conversation && conversation.status !== 'resolved' && conversation.inbox_id == filterInbox.id,
            );
            this.logger.verbose(`Found conversation: ${JSON.stringify(inboxConversation)}`);
          }

          if (inboxConversation) {
            this.logger.verbose(`Returning existing conversation ID: ${inboxConversation.id}`);
            this.cache.set(cacheKey, inboxConversation.id, 1800);
            return inboxConversation.id;
          }
        }

        const data = {
          contact_id: contactId.toString(),
          inbox_id: filterInbox.id.toString(),
        };

        if (this.provider.conversationPending) {
          data['status'] = 'pending';
        }

        const conversation = await client.conversations.create({
          accountId: this.provider.accountId,
          data,
        });

        if (!conversation) {
          this.logger.warn(`Conversation not created or found`);
          return null;
        }

        this.logger.verbose(`New conversation created of ${remoteJid} with ID: ${conversation.id}`);
        this.cache.set(cacheKey, conversation.id, 1800);
        return conversation.id;
      } finally {
        await this.cache.delete(lockKey);
        this.logger.verbose(`Block released for: ${lockKey}`);
      }
    } catch (error) {
      this.logger.error(`Error in createConversation: ${error}`);
      return null;
    }
  }

  public async getInbox(instance: InstanceDto): Promise<inbox | null> {
    const cacheKey = `${instance.instanceName}:getInbox`;
    if (await this.cache.has(cacheKey)) {
      return (await this.cache.get(cacheKey)) as inbox;
    }

    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    const inbox = (await client.inboxes.list({
      accountId: this.provider.accountId,
    })) as any;

    if (!inbox) {
      this.logger.warn('inbox not found');
      return null;
    }

    const findByName = inbox.payload.find((inbox) => inbox.name === this.getClientCwConfig().nameInbox);

    if (!findByName) {
      this.logger.warn('inbox not found');
      return null;
    }

    this.cache.set(cacheKey, findByName);
    return findByName;
  }

  public async getMessageOrigins(instance: InstanceDto, messageIds: string[]) {
    const origins: MessageOrigin[] = [];
    for (let offset = 0; offset < messageIds.length; offset += 4000) {
      origins.push(
        ...(await this.prismaRepository.messageOrigin.findMany({
          where: {
            Instance: { name: instance.instanceName },
            messageId: { in: messageIds.slice(offset, offset + 4000) },
          },
        })),
      );
    }
    return origins;
  }

  private async externalMessageAttributes(
    instance: InstanceDto,
    messageType: string,
    messageBody?: Pick<WAMessage, 'key'>,
  ): Promise<ExternalMessageAttributes> {
    if (messageType !== 'outgoing' || !messageBody?.key?.fromMe || !messageBody.key.id) return {};

    const [origin] = await this.getMessageOrigins(instance, [messageBody.key.id]);
    return externalOriginAttributes(origin);
  }

  public async createMessage(
    instance: InstanceDto,
    conversationId: number,
    content: string,
    messageType: 'incoming' | 'outgoing' | undefined,
    privateMessage?: boolean,
    attachments?: {
      content: unknown;
      encoding: string;
      filename: string;
    }[],
    messageBody?: any,
    sourceId?: string,
    quotedMsg?: MessageModel,
  ) {
    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    const replyToIds = await this.getReplyToIds(messageBody, instance);

    const sourceReplyId = quotedMsg?.chatwootMessageId || null;
    const externalAttributes = await this.externalMessageAttributes(instance, messageType, messageBody);

    const create = () =>
      client.messages.create({
        accountId: this.provider.accountId,
        conversationId: conversationId,
        data: {
          content: content,
          message_type: messageType,
          attachments: attachments,
          private: privateMessage || false,
          source_id: sourceId,
          content_attributes: {
            ...externalAttributes,
            ...replyToIds,
          },
          source_reply_id: sourceReplyId ? sourceReplyId.toString() : null,
        },
      });

    const message =
      sourceId && this.isImportHistoryAvailable()
        ? await chatwootImport.createLiveMessage({
            accountId: this.provider.accountId,
            conversationDisplayId: conversationId,
            sourceId,
            create,
          })
        : await create();

    if (!message) {
      this.logger.warn('message not found');
      return null;
    }

    return message;
  }

  public async getOpenConversationByContact(
    instance: InstanceDto,
    inbox: inbox,
    contact: generic_id & contact,
  ): Promise<conversation> {
    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    const conversations = (await client.contacts.listConversations({
      accountId: this.provider.accountId,
      id: contact.id,
    })) as any;

    return (
      conversations.payload.find(
        (conversation) => conversation.inbox_id === inbox.id && conversation.status === 'open',
      ) || undefined
    );
  }

  public async createBotMessage(
    instance: InstanceDto,
    content: string,
    messageType: 'incoming' | 'outgoing' | undefined,
    attachments?: {
      content: unknown;
      encoding: string;
      filename: string;
    }[],
  ) {
    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    const contact = await this.findContact(instance, '123456');

    if (!contact) {
      this.logger.warn('contact not found');
      return null;
    }

    const filterInbox = await this.getInbox(instance);

    if (!filterInbox) {
      this.logger.warn('inbox not found');
      return null;
    }

    const conversation = await this.getOpenConversationByContact(instance, filterInbox, contact);

    if (!conversation) {
      this.logger.warn('conversation not found');
      return;
    }

    const message = await client.messages.create({
      accountId: this.provider.accountId,
      conversationId: conversation.id,
      data: {
        content: content,
        message_type: messageType,
        attachments: attachments,
      },
    });

    if (!message) {
      this.logger.warn('message not found');
      return null;
    }

    return message;
  }

  private async sendData(
    conversationId: number,
    fileStream: Readable,
    fileName: string,
    messageType: 'incoming' | 'outgoing' | undefined,
    content?: string,
    instance?: InstanceDto,
    messageBody?: any,
    sourceId?: string,
    quotedMsg?: MessageModel,
  ) {
    const data = new FormData();

    if (content) {
      data.append('content', content);
    }

    data.append('message_type', messageType);

    data.append('attachments[]', fileStream, { filename: fileName });

    const sourceReplyId = quotedMsg?.chatwootMessageId || null;

    if (messageBody && instance) {
      const replyToIds = await this.getReplyToIds(messageBody, instance);

      const externalAttributes = await this.externalMessageAttributes(instance, messageType, messageBody);
      if (replyToIds.in_reply_to || replyToIds.in_reply_to_external_id || externalAttributes.external_source) {
        const content = JSON.stringify({
          ...externalAttributes,
          ...replyToIds,
        });
        data.append('content_attributes', content);
      }
    }

    if (sourceReplyId) {
      data.append('source_reply_id', sourceReplyId.toString());
    }

    if (sourceId) {
      data.append('source_id', sourceId);
    }

    const config = {
      method: 'post',
      maxBodyLength: Infinity,
      url: `${this.provider.url}/api/v1/accounts/${this.provider.accountId}/conversations/${conversationId}/messages`,
      headers: {
        api_access_token: this.provider.token,
        ...data.getHeaders(),
      },
      data: data,
    };

    try {
      const create = () => axios.request(config);
      const response =
        sourceId && this.isImportHistoryAvailable()
          ? await chatwootImport.createLiveMessage({
              accountId: this.provider.accountId,
              conversationDisplayId: conversationId,
              sourceId,
              create,
            })
          : await create();
      return response?.data ?? null;
    } catch (error) {
      this.logger.error(error);
    }
  }

  public async createBotQr(
    instance: InstanceDto,
    content: string,
    messageType: 'incoming' | 'outgoing' | undefined,
    fileStream?: Readable,
    fileName?: string,
  ) {
    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    if (!this.configService.get<Chatwoot>('CHATWOOT').BOT_CONTACT) {
      this.logger.log('Chatwoot bot contact is disabled');

      return true;
    }

    const contact = await this.findContact(instance, '123456');

    if (!contact) {
      this.logger.warn('contact not found');
      return null;
    }

    const filterInbox = await this.getInbox(instance);

    if (!filterInbox) {
      this.logger.warn('inbox not found');
      return null;
    }

    const conversation = await this.getOpenConversationByContact(instance, filterInbox, contact);

    if (!conversation) {
      this.logger.warn('conversation not found');
      return;
    }

    const data = new FormData();

    if (content) {
      data.append('content', content);
    }

    data.append('message_type', messageType);

    if (fileStream && fileName) {
      data.append('attachments[]', fileStream, { filename: fileName });
    }

    const config = {
      method: 'post',
      maxBodyLength: Infinity,
      url: `${this.provider.url}/api/v1/accounts/${this.provider.accountId}/conversations/${conversation.id}/messages`,
      headers: {
        api_access_token: this.provider.token,
        ...data.getHeaders(),
      },
      data: data,
    };

    try {
      const { data } = await axios.request(config);

      return data;
    } catch (error) {
      this.logger.error(error);
    }
  }

  public async sendAttachment(
    waInstance: any,
    number: string,
    media: any,
    caption?: string,
    options?: Options,
    origin: OutboundOrigin = { kind: 'api' },
  ) {
    const parsedMedia = path.parse(decodeURIComponent(media));
    let mimeType = mimeTypes.lookup(parsedMedia?.ext) || '';
    let fileName = parsedMedia?.name + parsedMedia?.ext;

    if (!mimeType) {
      const parts = media.split('/');
      fileName = decodeURIComponent(parts[parts.length - 1]);

      try {
        const download = () => axios.get(media, { responseType: 'arraybuffer', timeout: 60_000 });
        const response = await download().catch(async (error) => {
          if (origin.kind !== 'chatwoot' || !axios.isAxiosError(error) || error.response?.status !== 404) throw error;
          await new Promise((resolve) => setTimeout(resolve, 750));
          return download();
        });
        const contentType = response.headers['content-type'];
        if (typeof contentType !== 'string') throw new Error('Media response is missing a valid Content-Type.');
        mimeType = contentType;
      } catch (error) {
        if (origin.kind === 'chatwoot') throw new ChatwootSendError('media_prepare', error);
        throw error;
      }
    }

    let type = 'document';

    switch (mimeType.split('/')[0]) {
      case 'image':
        type = 'image';
        break;
      case 'video':
        type = 'video';
        break;
      case 'audio':
        type = 'audio';
        break;
      default:
        type = 'document';
        break;
    }

    if (type === 'audio') {
      const data: SendAudioDto = {
        number: number,
        audio: media,
        delay: Math.floor(Math.random() * (2000 - 500 + 1)) + 500,
        quoted: options?.quoted,
      };

      sendTelemetry('/message/sendWhatsAppAudio');

      const messageSent = await waInstance?.audioWhatsapp(data, null, true, origin);

      return messageSent;
    }

    const documentExtensions = ['.gif', '.svg', '.tiff', '.tif', '.dxf', '.dwg'];
    if (type === 'image' && parsedMedia && documentExtensions.includes(parsedMedia?.ext)) {
      type = 'document';
    }

    const data: SendMediaDto = {
      number: number,
      mediatype: type as any,
      fileName: fileName,
      media: media,
      delay: 1200,
      quoted: options?.quoted,
    };

    sendTelemetry('/message/sendMedia');

    if (caption) {
      data.caption = caption;
    }

    const messageSent = await waInstance?.mediaMessage(data, null, true, origin);

    return messageSent;
  }

  private async onSendMessageError(provider: ChatwootModel, conversation: number, reason: string) {
    const client = new ChatwootClient({ config: this.getClientCwConfig(provider) });
    await client.messages.create({
      accountId: Number(provider.accountId),
      conversationId: conversation,
      data: {
        content: i18next.t(`cw.message.sendError.${reason}`),
        message_type: 'outgoing',
        private: true,
      },
    });
  }

  public async receiveWebhook(instance: InstanceDto, body: any) {
    const conversation = body?.conversation;
    const snapshots = conversation?.messages;
    // The conversation snapshot may describe a newer message than the webhook event.
    const snapshot = Array.isArray(snapshots)
      ? (snapshots.find((message) => message?.id === body.id) ??
        (snapshots.length === 1 && snapshots[0]?.id == null ? snapshots[0] : undefined))
      : undefined;
    const sourceId = body?.source_id ?? snapshot?.source_id;
    const skipDelivery =
      body?.private ||
      body?.content_attributes?.external_echo === true ||
      body?.content_attributes?.external_source === 'evolution_api';
    const contact = conversation?.meta?.sender;
    const chatId =
      contact?.identifier ||
      (typeof contact?.phone_number === 'string' ? contact.phone_number.replace('+', '') : undefined);
    const isOutbound =
      body?.event === 'message_created' &&
      body.message_type === 'outgoing' &&
      !skipDelivery &&
      !(typeof sourceId === 'string' && sourceId.startsWith('WAID:')) &&
      chatId !== '123456';
    const outboundKey = isOutbound && body.id && body.inbox?.id
      ? JSON.stringify([instance.instanceName, body.inbox.id, body.id])
      : undefined;
    if (outboundKey && ChatwootService.inFlightOutbound.has(outboundKey)) {
      return { outboundError: 'WhatsApp delivery is still in progress' };
    }
    if (outboundKey) ChatwootService.inFlightOutbound.add(outboundKey);

    let sendConfirmed = false;
    let provider: ChatwootModel | null = null;

    try {
      await new Promise((resolve) => setTimeout(resolve, 500));

      provider = await this.getProvider(instance);
      if (!provider) {
        if (isOutbound) throw new Error('Chatwoot provider unavailable');
        return null;
      }

      this.provider = provider;
      const deliveryTarget = this.deliveryTarget(provider);

      if (
        provider.reopenConversation === false &&
        body.event === 'conversation_status_changed' &&
        body.status === 'resolved' &&
        body.meta?.sender?.identifier
      ) {
        const keyToDelete = `${instance.instanceName}:createConversation-${body.meta.sender.identifier}`;
        this.cache.delete(keyToDelete);
      }

      if (!conversation || skipDelivery || (body.event === 'message_updated' && !body.content_attributes?.deleted)) {
        if (isOutbound) throw new Error('Chatwoot conversation unavailable');
        return { message: 'bot' };
      }

      // Chatwoot to Whatsapp
      const messageReceived = body.content
        ? body.content
            .replaceAll(/(?<!\*)\*((?!\s)([^\n*]+?)(?<!\s))\*(?!\*)/g, '_$1_') // Substitui * por _
            .replaceAll(/\*{2}((?!\s)([^\n*]+?)(?<!\s))\*{2}/g, '*$1*') // Substitui ** por *
            .replaceAll(/~{2}((?!\s)([^\n*]+?)(?<!\s))~{2}/g, '~$1~') // Substitui ~~ por ~
            .replaceAll(/(?<!`)`((?!\s)([^`*]+?)(?<!\s))`(?!`)/g, '```$1```') // Substitui ` por ```
        : body.content;

      const senderName = snapshot?.sender?.available_name || body?.sender?.name;
      const waInstance = this.waMonitor.waInstances[instance.instanceName];
      if (!waInstance) {
        if (isOutbound) throw new Error('WhatsApp instance unavailable');
        return { message: 'bot' };
      }
      instance.instanceId = waInstance.instanceId;

      if (body.event === 'message_updated' && body.content_attributes?.deleted) {
        const message = await this.prismaRepository.message.findFirst({
          where: {
            chatwootMessageId: body.id,
            instanceId: instance.instanceId,
          },
        });

        if (message) {
          const key = message.key as WAMessageKey;

          await waInstance?.client.sendMessage(key.remoteJid, { delete: key });

          await this.prismaRepository.message.deleteMany({
            where: {
              instanceId: instance.instanceId,
              chatwootMessageId: body.id,
            },
          });
        }
        return { message: 'bot' };
      }

      const cwBotContact = this.configService.get<Chatwoot>('CHATWOOT').BOT_CONTACT;

      if (chatId === '123456' && body.message_type === 'outgoing') {
        const command = messageReceived.replace('/', '');

        if (cwBotContact && (command.includes('init') || command.includes('iniciar'))) {
          const state = waInstance?.connectionStatus?.state;

          if (state !== 'open') {
            const number = command.split(':')[1];
            await waInstance.connectToWhatsapp(number);
          } else {
            await this.createBotMessage(
              instance,
              i18next.t('cw.inbox.alreadyConnected', {
                inboxName: body.inbox.name,
              }),
              'incoming',
            );
          }
        }

        if (command === 'clearcache') {
          waInstance.clearCacheChatwoot();
          await this.createBotMessage(
            instance,
            i18next.t('cw.inbox.clearCache', {
              inboxName: body.inbox.name,
            }),
            'incoming',
          );
        }

        if (command === 'status') {
          const state = waInstance?.connectionStatus?.state;

          if (!state) {
            await this.createBotMessage(
              instance,
              i18next.t('cw.inbox.notFound', {
                inboxName: body.inbox.name,
              }),
              'incoming',
            );
          }

          if (state) {
            await this.createBotMessage(
              instance,
              i18next.t('cw.inbox.status', {
                inboxName: body.inbox.name,
                state: state,
              }),
              'incoming',
            );
          }
        }

        if (cwBotContact && (command === 'disconnect' || command === 'desconectar')) {
          const msgLogout = i18next.t('cw.inbox.disconnect', {
            inboxName: body.inbox.name,
          });

          await this.createBotMessage(instance, msgLogout, 'incoming');

          await waInstance?.client?.logout('Log out instance: ' + instance.instanceName);
          await waInstance?.client?.ws?.close();
        }
      }

      if (isOutbound) {
        if (!chatId) throw new Error('WhatsApp recipient unavailable');

        const attachments: { data_url?: unknown }[] = body.attachments ?? snapshot?.attachments ?? [];
        const attachmentUrls = attachments.map((attachment) => {
          const url = attachment?.data_url;
          if (typeof url !== 'string' || !url.trim()) throw new Error('Chatwoot attachment URL unavailable');
          return url;
        });
        const origin: OutboundOrigin = {
          kind: 'chatwoot',
          accountId: provider.accountId,
          messageId: body.id,
          inboxId: body.inbox.id,
          conversationId: conversation.id,
          expectedParts: Math.max(attachmentUrls.length, 1),
        };
        if (body.evolution_retry === true) {
          if (
            !provider.enabled ||
            String(body.account?.id) !== provider.accountId ||
            !Number.isSafeInteger(origin.messageId) ||
            !Number.isSafeInteger(origin.inboxId) ||
            !Number.isSafeInteger(origin.conversationId) ||
            sourceId ||
            body.status !== 'failed' ||
            body.content_attributes?.deleted
          ) {
            return { outboundError: 'Invalid Evolution retry' };
          }
          // Origins are written before relay. Even one part makes the outcome ambiguous.
          const previous = await this.prismaRepository.messageOrigin.findFirst({
            where: {
              instanceId: instance.instanceId,
              chatwootAccountId: origin.accountId,
              chatwootMessageId: origin.messageId,
              chatwootInboxId: origin.inboxId,
            },
            select: { messageId: true },
          });
          if (previous) return { outboundError: 'Previous WhatsApp send requires reconciliation' };
        }

        const mapping: ChatwootMessage = {
          accountId: origin.accountId,
          messageId: origin.messageId,
          inboxId: origin.inboxId,
          conversationId: origin.conversationId,
          contactInboxSourceId: conversation.contact_inbox?.source_id,
        };
        let formatText: string;
        if (senderName === null || senderName === undefined) {
          formatText = messageReceived;
        } else {
          const formattedDelimiter = provider.signDelimiter ? provider.signDelimiter.replace(/\\n/g, '\n') : '\n';
          const textToConcat = provider.signMsg ? [`*${senderName}:*`] : [];
          textToConcat.push(messageReceived);

          formatText = textToConcat.join(formattedDelimiter);
        }

        const quoted = await this.getQuotedMessage(body, instance);
        if (attachmentUrls.length > 0) {
          const sentAttachments: MessageModel[] = [];
          for (const url of attachmentUrls) {
            const sent = await this.sendAttachment(
              waInstance,
              chatId,
              url,
              messageReceived ? formatText : undefined,
              { quoted },
              origin,
            );
            if (!sent?.key?.id) throw new Error('WhatsApp attachment ID unavailable');
            sentAttachments.push(sent);
          }
          sendConfirmed = true;

          // A source ID in Vartana would mask a webhook error from a later attachment.
          for (const sent of sentAttachments) {
            await this.updateChatwootMessageId(sent, mapping, instance, deliveryTarget);
          }
        } else {
          sendTelemetry('/message/sendText');
          const data: SendTextDto = {
            number: chatId,
            text: formatText,
            delay: Math.floor(Math.random() * (2000 - 500 + 1)) + 500,
            quoted,
          };
          const sent = await waInstance.textMessage(data, true, origin);
          if (!sent?.key?.id) throw new Error('WhatsApp message ID unavailable');
          sendConfirmed = true;

          if (Long.isLong(sent.messageTimestamp)) {
            sent.messageTimestamp = sent.messageTimestamp.toNumber();
          }
          await this.updateChatwootMessageId(sent, mapping, instance, deliveryTarget);
        }

        const chatwootRead = this.configService.get<Chatwoot>('CHATWOOT').MESSAGE_READ;
        if (chatwootRead) {
          const lastMessage = await this.prismaRepository.message.findFirst({
            where: {
              key: {
                path: ['fromMe'],
                equals: false,
              },
              instanceId: instance.instanceId,
            },
          });
          if (lastMessage && !lastMessage.chatwootIsRead) {
            const key = lastMessage.key as WAMessageKey;

            waInstance?.markMessageAsRead({
              readMessages: [
                {
                  id: key.id,
                  fromMe: key.fromMe,
                  remoteJid: key.remoteJid,
                },
              ],
            });
            const updateMessage = {
              chatwootMessageId: lastMessage.chatwootMessageId,
              chatwootConversationId: lastMessage.chatwootConversationId,
              chatwootInboxId: lastMessage.chatwootInboxId,
              chatwootContactInboxSourceId: lastMessage.chatwootContactInboxSourceId,
              chatwootIsRead: true,
            };

            await this.prismaRepository.message.updateMany({
              where: {
                instanceId: instance.instanceId,
                key: {
                  path: ['id'],
                  equals: key.id,
                },
              },
              data: updateMessage,
            });
          }
        }
      }

      if (body.message_type === 'template' && body.event === 'message_created') {
        const data: SendTextDto = {
          number: chatId,
          text: body.content.replace(/\\\r\n|\\\n|\n/g, '\n'),
          delay: Math.floor(Math.random() * (2000 - 500 + 1)) + 500,
        };

        sendTelemetry('/message/sendText');

        await waInstance?.textMessage(data);
      }

      return { message: 'bot' };
    } catch (error) {
      if (isOutbound && !sendConfirmed) {
        const { outboundError, reason, stage, upstreamStatus } = describeChatwootSendError(error);
        this.logger.error({
          event: 'chatwoot.outbound.failed',
          instanceName: instance.instanceName,
          messageId: body.id,
          stage,
          reason,
          upstreamStatus,
          outboundError,
        });
        if (provider && conversation?.id && reason !== 'pre_key_rejected') {
          void this.onSendMessageError(provider, conversation.id, reason).catch(() => {
            this.logger.warn({
              event: 'chatwoot.outbound.note_failed',
              instanceName: instance.instanceName,
              messageId: body.id,
            });
          });
        }
        return { outboundError };
      }

      this.logger.error(error);
      return { message: 'bot' };
    } finally {
      if (outboundKey) ChatwootService.inFlightOutbound.delete(outboundKey);
    }
  }

  private async updateChatwootMessageId(
    message: MessageModel,
    chatwootMessageIds: ChatwootMessage,
    instance: InstanceDto,
    deliveryTarget: string,
  ) {
    const key = message.key as WAMessageKey;

    if (!chatwootMessageIds.messageId || !key?.id) {
      return;
    }

    // Use raw SQL to avoid JSON path issues
    const result = await this.prismaRepository.$executeRaw`
      UPDATE "Message" 
      SET 
        "chatwootMessageId" = ${chatwootMessageIds.messageId},
        "chatwootConversationId" = ${chatwootMessageIds.conversationId},
        "chatwootInboxId" = ${chatwootMessageIds.inboxId},
        "chatwootDeliveryTarget" = ${deliveryTarget},
        "chatwootContactInboxSourceId" = ${chatwootMessageIds.contactInboxSourceId},
        "chatwootIsRead" = ${chatwootMessageIds.isRead || false}
      WHERE "instanceId" = ${instance.instanceId} 
      AND "key"->>'id' = ${key.id}
    `;

    this.logger.verbose(`Update result: ${result} rows affected`);

    if (this.isImportHistoryAvailable()) {
      try {
        await chatwootImport.updateMessageSourceID(
          chatwootMessageIds.messageId,
          key.id,
          chatwootMessageIds.accountId,
          chatwootMessageIds.inboxId,
        );
      } catch (error) {
        this.logger.error(`Error updating Chatwoot message source ID: ${error}`);
      }
    }
  }

  public async syncMessageReceiptStatus(instance: InstanceDto, messageId: string) {
    const provider = await this.getProvider(instance);
    if (!provider?.enabled) return null;
    if (!provider.accountId || !provider.url || !provider.token)
      throw new Error('Incomplete Chatwoot receipt configuration');
    const deliveryTarget = this.deliveryTarget(provider);
    const message = await this.prismaRepository.message.findFirst({
      where: { id: messageId, instanceId: instance.instanceId, chatwootDeliveryTarget: deliveryTarget },
    });
    if (!message?.chatwootMessageId || !message.chatwootConversationId) return null;
    const key = message.key;
    if (!key || typeof key !== 'object' || Array.isArray(key) || key.fromMe !== true || typeof key.id !== 'string')
      return null;
    const origin = await this.prismaRepository.messageOrigin.findUnique({
      where: { instanceId_messageId: { instanceId: instance.instanceId, messageId: key.id } },
    });
    if (
      origin?.origin === 'chatwoot' &&
      (origin.chatwootAccountId !== provider.accountId ||
        origin.chatwootMessageId !== message.chatwootMessageId ||
        origin.chatwootInboxId !== message.chatwootInboxId ||
        origin.chatwootConversationId !== message.chatwootConversationId)
    ) {
      throw new Error('Receipt mapping does not belong to the configured Chatwoot destination');
    }
    const related = await this.prismaRepository.message.findMany({
      where: {
        instanceId: instance.instanceId,
        chatwootMessageId: message.chatwootMessageId,
        chatwootDeliveryTarget: deliveryTarget,
      },
      select: {
        id: true,
        status: true,
        chatwootConversationId: true,
        chatwootInboxId: true,
        chatwootMessageParts: true,
      },
    });
    if (
      related.some(
        (row) =>
          row.chatwootConversationId !== message.chatwootConversationId ||
          row.chatwootInboxId !== message.chatwootInboxId,
      )
    ) {
      throw new Error('Conflicting receipt mappings for one Chatwoot message');
    }
    if (related.some((row) => row.chatwootMessageParts && related.length < row.chatwootMessageParts)) return null;
    const status = related.every((row) => row.status === 'READ' || row.status === 'PLAYED')
      ? 'read'
      : related.every((row) => ['DELIVERY_ACK', 'READ', 'PLAYED'].includes(row.status))
        ? 'delivered'
        : null;
    if (!status) return null;
    const response = await axios.patch(
      `${provider.url.replace(/\/$/, '')}/api/v1/accounts/${encodeURIComponent(provider.accountId)}/conversations/${message.chatwootConversationId}/messages/${message.chatwootMessageId}`,
      { status },
      { headers: { api_access_token: provider.token }, timeout: 15000 },
    );
    // Do not clear a newer receipt that arrived while this HTTP request was in flight.
    await this.prismaRepository.$transaction(
      related.map((row) =>
        this.prismaRepository.message.updateMany({
          where: {
            id: row.id,
            instanceId: instance.instanceId,
            status: row.status,
            chatwootMessageId: message.chatwootMessageId,
            chatwootDeliveryTarget: deliveryTarget,
            chatwootConversationId: row.chatwootConversationId,
            chatwootInboxId: row.chatwootInboxId,
          },
          data: { chatwootReceiptPending: false },
        }),
      ),
    );
    return response;
  }

  private readonly reconcilingReceiptInstances = new Set<string>();

  public async replayPendingReceiptStatuses(instance: InstanceDto): Promise<void> {
    if (!instance.instanceId) throw new Error('Missing instance ID for receipt reconciliation');
    const target = await this.prismaRepository.instance.findFirst({
      where: { id: instance.instanceId, name: instance.instanceName },
      select: { id: true },
    });
    if (!target) throw new Error('Receipt reconciliation instance mismatch');
    if (this.reconcilingReceiptInstances.has(instance.instanceId)) return;
    this.reconcilingReceiptInstances.add(instance.instanceId);
    try {
      if (!this.configService.get<Chatwoot>('CHATWOOT').ENABLED) return;
      const provider = await this.getProvider(instance);
      if (!provider?.enabled) return;
      const deliveryTarget = this.deliveryTarget(provider);
      let cursor: string | undefined;
      for (;;) {
        const messages = await this.prismaRepository.message.findMany({
          where: {
            instanceId: instance.instanceId,
            chatwootReceiptPending: true,
            chatwootDeliveryTarget: deliveryTarget,
            chatwootMessageId: { not: null },
            chatwootConversationId: { not: null },
            ...(cursor ? { id: { gt: cursor } } : {}),
          },
          orderBy: { id: 'asc' },
          take: 100,
          select: { id: true },
        });
        if (!messages.length) break;
        for (const message of messages) {
          cursor = message.id;
          try {
            await this.syncMessageReceiptStatus(instance, message.id);
          } catch (error) {
            this.logger.error({
              event: 'chatwoot.receipt.reconcile.failed',
              instanceId: instance.instanceId,
              recordId: message.id,
              cause: error instanceof Error ? error.name : 'Unknown',
            });
          }
        }
      }
    } finally {
      this.reconcilingReceiptInstances.delete(instance.instanceId);
    }
  }

  private async getMessageByKeyId(instance: InstanceDto, keyId: string): Promise<MessageModel> {
    // Use raw SQL query to avoid JSON path issues with Prisma
    const messages = await this.prismaRepository.$queryRaw`
      SELECT * FROM "Message" 
      WHERE "instanceId" = ${instance.instanceId} 
      AND "key"->>'id' = ${keyId}
      LIMIT 1
    `;

    return (messages as MessageModel[])[0] || null;
  }

  private async getReplyToIds(
    msg: any,
    instance: InstanceDto,
  ): Promise<{ in_reply_to: string; in_reply_to_external_id: string }> {
    let inReplyTo = null;
    let inReplyToExternalId = null;

    if (msg) {
      inReplyToExternalId = msg.message?.extendedTextMessage?.contextInfo?.stanzaId ?? msg.contextInfo?.stanzaId;
      if (inReplyToExternalId) {
        const message = await this.getMessageByKeyId(instance, inReplyToExternalId);
        if (message?.chatwootMessageId) {
          inReplyTo = message.chatwootMessageId;
        }
      }
    }

    return {
      in_reply_to: inReplyTo,
      in_reply_to_external_id: inReplyToExternalId,
    };
  }

  private async getQuotedMessage(msg: any, instance: InstanceDto): Promise<Quoted> {
    if (msg?.content_attributes?.in_reply_to) {
      const message = await this.prismaRepository.message.findFirst({
        where: {
          chatwootMessageId: msg?.content_attributes?.in_reply_to,
          instanceId: instance.instanceId,
        },
      });

      const key = message?.key as WAMessageKey;
      const messageContent = message?.message as WAMessageContent;

      if (messageContent && key?.id) {
        return {
          key: key,
          message: messageContent,
        };
      }
    }

    return null;
  }

  private isMediaMessage(message: any) {
    const media = [
      'imageMessage',
      'documentMessage',
      'documentWithCaptionMessage',
      'audioMessage',
      'videoMessage',
      'stickerMessage',
      'viewOnceMessageV2',
    ];

    const messageKeys = Object.keys(message);

    const result = messageKeys.some((key) => media.includes(key));

    return result;
  }

  private isInteractiveButtonMessage(messageType: string, message: any) {
    return messageType === 'interactiveMessage' && message.interactiveMessage?.nativeFlowMessage?.buttons?.length > 0;
  }

  private getAdsMessage(msg: any) {
    interface AdsMessage {
      title: string;
      body: string;
      thumbnailUrl: string;
      sourceUrl: string;
    }

    const adsMessage: AdsMessage | undefined = {
      title: msg.extendedTextMessage?.contextInfo?.externalAdReply?.title || msg.contextInfo?.externalAdReply?.title,
      body: msg.extendedTextMessage?.contextInfo?.externalAdReply?.body || msg.contextInfo?.externalAdReply?.body,
      thumbnailUrl:
        msg.extendedTextMessage?.contextInfo?.externalAdReply?.thumbnailUrl ||
        msg.contextInfo?.externalAdReply?.thumbnailUrl,
      sourceUrl:
        msg.extendedTextMessage?.contextInfo?.externalAdReply?.sourceUrl || msg.contextInfo?.externalAdReply?.sourceUrl,
    };

    return adsMessage;
  }

  private getReactionMessage(msg: any) {
    interface ReactionMessage {
      key: {
        id: string;
        fromMe: boolean;
        remoteJid: string;
        participant?: string;
      };
      text: string;
    }
    const reactionMessage: ReactionMessage | undefined = msg?.reactionMessage;

    return reactionMessage;
  }

  private getTypeMessage(msg: any) {
    const types = {
      conversation: msg.conversation,
      imageMessage: msg.imageMessage?.caption,
      videoMessage: msg.videoMessage?.caption,
      extendedTextMessage: msg.extendedTextMessage?.text,
      messageContextInfo: msg.messageContextInfo?.stanzaId,
      stickerMessage: undefined,
      documentMessage: msg.documentMessage?.caption,
      documentWithCaptionMessage: msg.documentWithCaptionMessage?.message?.documentMessage?.caption,
      audioMessage: msg.audioMessage ? (msg.audioMessage.caption ?? '') : undefined,
      contactMessage: msg.contactMessage?.vcard,
      contactsArrayMessage: msg.contactsArrayMessage,
      locationMessage: msg.locationMessage,
      liveLocationMessage: msg.liveLocationMessage,
      listMessage: msg.listMessage,
      listResponseMessage: msg.listResponseMessage,
      viewOnceMessageV2:
        msg?.message?.viewOnceMessageV2?.message?.imageMessage?.url ||
        msg?.message?.viewOnceMessageV2?.message?.videoMessage?.url ||
        msg?.message?.viewOnceMessageV2?.message?.audioMessage?.url,
    };

    return types;
  }

  private getMessageContent(types: any) {
    const typeKey = Object.keys(types).find((key) => types[key] !== undefined);

    let result = typeKey ? types[typeKey] : undefined;

    // Remove externalAdReplyBody| in Chatwoot (Already Have)
    if (result && typeof result === 'string' && result.includes('externalAdReplyBody|')) {
      result = result.split('externalAdReplyBody|').filter(Boolean).join('');
    }

    if (typeKey === 'locationMessage' || typeKey === 'liveLocationMessage') {
      const latitude = result.degreesLatitude;
      const longitude = result.degreesLongitude;

      const locationName = result?.name;
      const locationAddress = result?.address;

      const formattedLocation =
        `*${i18next.t('cw.locationMessage.location')}:*\n\n` +
        `_${i18next.t('cw.locationMessage.latitude')}:_ ${latitude} \n` +
        `_${i18next.t('cw.locationMessage.longitude')}:_ ${longitude} \n` +
        (locationName ? `_${i18next.t('cw.locationMessage.locationName')}:_ ${locationName}\n` : '') +
        (locationAddress ? `_${i18next.t('cw.locationMessage.locationAddress')}:_ ${locationAddress} \n` : '') +
        `_${i18next.t('cw.locationMessage.locationUrl')}:_ ` +
        `https://www.google.com/maps/search/?api=1&query=${latitude},${longitude}`;

      return formattedLocation;
    }

    if (typeKey === 'contactMessage') {
      const vCardData = result.split('\n');
      const contactInfo = {};

      vCardData.forEach((line) => {
        const [key, value] = line.split(':');
        if (key && value) {
          contactInfo[key] = value;
        }
      });

      let formattedContact =
        `*${i18next.t('cw.contactMessage.contact')}:*\n\n` +
        `_${i18next.t('cw.contactMessage.name')}:_ ${contactInfo['FN']}`;

      let numberCount = 1;
      Object.keys(contactInfo).forEach((key) => {
        if (key.startsWith('item') && key.includes('TEL')) {
          const phoneNumber = contactInfo[key];
          formattedContact += `\n_${i18next.t('cw.contactMessage.number')} (${numberCount}):_ ${phoneNumber}`;
          numberCount++;
        } else if (key.includes('TEL')) {
          const phoneNumber = contactInfo[key];
          formattedContact += `\n_${i18next.t('cw.contactMessage.number')} (${numberCount}):_ ${phoneNumber}`;
          numberCount++;
        }
      });

      return formattedContact;
    }

    if (typeKey === 'contactsArrayMessage') {
      const formattedContacts = result.contacts.map((contact) => {
        const vCardData = contact.vcard.split('\n');
        const contactInfo = {};

        vCardData.forEach((line) => {
          const [key, value] = line.split(':');
          if (key && value) {
            contactInfo[key] = value;
          }
        });

        let formattedContact = `*${i18next.t('cw.contactMessage.contact')}:*\n\n_${i18next.t(
          'cw.contactMessage.name',
        )}:_ ${contact.displayName}`;

        let numberCount = 1;
        Object.keys(contactInfo).forEach((key) => {
          if (key.startsWith('item') && key.includes('TEL')) {
            const phoneNumber = contactInfo[key];
            formattedContact += `\n_${i18next.t('cw.contactMessage.number')} (${numberCount}):_ ${phoneNumber}`;
            numberCount++;
          } else if (key.includes('TEL')) {
            const phoneNumber = contactInfo[key];
            formattedContact += `\n_${i18next.t('cw.contactMessage.number')} (${numberCount}):_ ${phoneNumber}`;
            numberCount++;
          }
        });

        return formattedContact;
      });

      const formattedContactsArray = formattedContacts.join('\n\n');

      return formattedContactsArray;
    }

    if (typeKey === 'listMessage') {
      const listTitle = result?.title || 'Unknown';
      const listDescription = result?.description || 'Unknown';
      const listFooter = result?.footerText || 'Unknown';

      let formattedList =
        '*List Menu:*\n\n' +
        '_Title_: ' +
        listTitle +
        '\n' +
        '_Description_: ' +
        listDescription +
        '\n' +
        '_Footer_: ' +
        listFooter;

      if (result.sections && result.sections.length > 0) {
        result.sections.forEach((section, sectionIndex) => {
          formattedList += '\n\n*Section ' + (sectionIndex + 1) + ':* ' + section.title || 'Unknown\n';

          if (section.rows && section.rows.length > 0) {
            section.rows.forEach((row, rowIndex) => {
              formattedList += '\n*Line ' + (rowIndex + 1) + ':*\n';
              formattedList += '_▪️ Title:_ ' + (row.title || 'Unknown') + '\n';
              formattedList += '_▪️ Description:_ ' + (row.description || 'Unknown') + '\n';
              formattedList += '_▪️ ID:_ ' + (row.rowId || 'Unknown') + '\n';
            });
          } else {
            formattedList += '\nNo lines found in this section.\n';
          }
        });
      } else {
        formattedList += '\nNo sections found.\n';
      }

      return formattedList;
    }

    if (typeKey === 'listResponseMessage') {
      const responseTitle = result?.title || 'Unknown';
      const responseDescription = result?.description || 'Unknown';
      const responseRowId = result?.singleSelectReply?.selectedRowId || 'Unknown';

      const formattedResponseList =
        '*List Response:*\n\n' +
        '_Title_: ' +
        responseTitle +
        '\n' +
        '_Description_: ' +
        responseDescription +
        '\n' +
        '_ID_: ' +
        responseRowId;
      return formattedResponseList;
    }

    return result;
  }

  public getConversationMessage(msg: any) {
    const types = this.getTypeMessage(msg);

    const messageContent = this.getMessageContent(types);

    return messageContent;
  }

  public async eventWhatsapp(event: string, instance: InstanceDto, body: any, onDownloadFailed?: () => void) {
    if ((event === Events.MESSAGES_UPSERT || event === Events.SEND_MESSAGE) && isReactionRemoval(body?.message)) {
      return null;
    }
    try {
      const waInstance = this.waMonitor.waInstances[instance.instanceName];

      if (!waInstance) {
        this.logger.warn('wa instance not found');
        return null;
      }

      const client = await this.clientCw(instance);

      if (!client) {
        this.logger.warn('client not found');
        return null;
      }

      const originalRemoteJid = body?.key?.remoteJid;
      if (event === 'messages.upsert' || event === 'send.message') {
        if (body.key?.fromMe && body.key.id) {
          const [origin] = await this.getMessageOrigins(instance, [body.key.id]);
          if (origin?.origin === 'chatwoot') {
            if (origin.chatwootAccountId !== this.provider.accountId) {
              throw new Error('Message origin belongs to a different Chatwoot account.');
            }
            return {
              id: origin.chatwootMessageId,
              inbox_id: origin.chatwootInboxId,
              conversation_id: origin.chatwootConversationId,
            };
          }
        }
        const remoteJid = await this.resolveChatJid(instance, body.key);
        if (!remoteJid) {
          this.logger.warn({
            event: 'chatwoot.identity.pending',
            instanceName: instance.instanceName,
            messageId: body.key.id,
          });
          return null;
        }
        body = { ...body, key: { ...body.key, remoteJid } };
      }

      if (this.provider?.ignoreJids && this.provider?.ignoreJids.length > 0) {
        const ignoreJids: any = this.provider?.ignoreJids;

        let ignoreGroups = false;
        let ignoreContacts = false;

        if (ignoreJids.includes('@g.us')) {
          ignoreGroups = true;
        }

        if (ignoreJids.includes('@s.whatsapp.net')) {
          ignoreContacts = true;
        }

        if (ignoreGroups && body?.key?.remoteJid.endsWith('@g.us')) {
          this.logger.warn('Ignoring message from group: ' + body?.key?.remoteJid);
          return;
        }

        if (ignoreContacts && body?.key?.remoteJid.endsWith('@s.whatsapp.net')) {
          this.logger.warn('Ignoring message from contact: ' + body?.key?.remoteJid);
          return;
        }

        if (ignoreJids.includes(body?.key?.remoteJid) || ignoreJids.includes(originalRemoteJid)) {
          this.logger.warn('Ignoring message from jid: ' + body?.key?.remoteJid);
          return;
        }
      }

      if (event === 'messages.upsert' || event === 'send.message') {
        if (body.key.remoteJid === 'status@broadcast') {
          return;
        }

        const normalized = normalizeMessageContent(body.message) ?? body.message;
        if (!normalized) return;
        const content = receivedContent(normalized);
        const converted = content !== normalized;
        if (converted && (body.key.fromMe || !allowRichMessage(body.messageTimestamp, getContentType(normalized)))) return;
        body = {
          ...body,
          message: content,
          messageType: converted ? getContentType(content) : body.messageType,
        };

        const originalMessage = await this.getConversationMessage(body.message);
        const bodyMessage = originalMessage
          ? originalMessage
              .replaceAll(/\*((?!\s)([^\n*]+?)(?<!\s))\*/g, '**$1**')
              .replaceAll(/_((?!\s)([^\n_]+?)(?<!\s))_/g, '*$1*')
              .replaceAll(/~((?!\s)([^\n~]+?)(?<!\s))~/g, '~~$1~~')
          : originalMessage;

        if (bodyMessage && bodyMessage.includes('/survey/responses/') && bodyMessage.includes('http')) {
          return;
        }

        const quotedId =
          body.contextInfo?.stanzaId ||
          body.message?.contextInfo?.stanzaId ||
          (converted && content[body.messageType]?.contextInfo?.stanzaId);

        let quotedMsg = null;

        if (quotedId && instance.instanceId)
          quotedMsg = await this.prismaRepository.message.findFirst({
            where: {
              instanceId: instance.instanceId,
              key: {
                path: ['id'],
                equals: quotedId,
              },
              chatwootMessageId: {
                not: null,
              },
            },
          });

        const isMedia = this.isMediaMessage(body.message);

        const adsMessage = converted ? null : this.getAdsMessage(body);

        const reactionMessage = this.getReactionMessage(body.message);
        const isInteractiveButtonMessage = this.isInteractiveButtonMessage(body.messageType, body.message);

        if (!bodyMessage && !isMedia && !reactionMessage && !isInteractiveButtonMessage) {
          this.logger.warn('no body message found');
          return;
        }

        const getConversation = await this.createConversation(instance, body);

        if (!getConversation) {
          this.logger.warn('conversation not found');
          return;
        }

        const messageType = body.key.fromMe ? 'outgoing' : 'incoming';

        if (isMedia) {
          const downloadBase64 = await waInstance.getBase64FromMediaMessage({ message: { ...body } }).catch((error) => {
            onDownloadFailed?.();
            throw error;
          });

          let nameFile: string;
          const messageBody = body?.message[body?.messageType];
          const originalFilename =
            messageBody?.fileName || messageBody?.filename || messageBody?.message?.documentMessage?.fileName;
          if (originalFilename) {
            const parsedFile = path.parse(originalFilename);
            if (parsedFile.name && parsedFile.ext) {
              nameFile = `${parsedFile.name}-${Math.floor(Math.random() * (99 - 10 + 1) + 10)}${parsedFile.ext}`;
            }
          }

          if (!nameFile) {
            nameFile = `${Math.random().toString(36).substring(7)}.${mimeTypes.extension(downloadBase64.mimetype) || ''}`;
          }

          const fileData = Buffer.from(downloadBase64.base64, 'base64');

          const fileStream = new Readable();
          fileStream._read = () => {};
          fileStream.push(fileData);
          fileStream.push(null);

          if (body.key.remoteJid.includes('@g.us')) {
            const content = groupContent(body.key, body.pushName, bodyMessage);
          const send = await this.sendData(
              getConversation,
              fileStream,
              nameFile,
              messageType,
              content,
              instance,
              body,
              'WAID:' + body.key.id,
              quotedMsg,
            );

            if (!send) {
              this.logger.warn('message not sent');
              return;
            }

            return send;
          } else {
            const send = await this.sendData(
              getConversation,
              fileStream,
              nameFile,
              messageType,
              bodyMessage,
              instance,
              body,
              'WAID:' + body.key.id,
              quotedMsg,
            );

            if (!send) {
              this.logger.warn('message not sent');
              return;
            }

            return send;
          }
        }

        if (reactionMessage) {
          if (reactionMessage.text) {
            const send = await this.createMessage(
              instance,
              getConversation,
              reactionMessage.text,
              messageType,
              false,
              [],
              {
                key: body.key,
                message: { extendedTextMessage: { contextInfo: { stanzaId: reactionMessage.key.id } } },
              },
              'WAID:' + body.key.id,
              quotedMsg,
            );
            if (!send) {
              this.logger.warn('message not sent');
              return;
            }
            return send;
          }

          return;
        }

        if (isInteractiveButtonMessage) {
          const buttons = body.message.interactiveMessage.nativeFlowMessage.buttons;

          for (const button of buttons) {
            if (button.name !== 'payment_info') continue;
            let paymentSettings;
            try {
              paymentSettings = JSON.parse(button.buttonParamsJson)?.payment_settings;
            } catch {
              continue;
            }
            if (paymentSettings?.[0]?.type === 'pix_static_code' && typeof paymentSettings[0].pix_static_code?.key === 'string') {
              const pixSettings = paymentSettings[0].pix_static_code;
              const pixKeyType = (() => {
                switch (pixSettings.key_type) {
                  case 'EVP':
                    return 'Chave Aleatória';
                  case 'EMAIL':
                    return 'E-mail';
                  case 'PHONE':
                    return 'Telefone';
                  default:
                    return pixSettings.key_type;
                }
              })();
              const pixKey = pixSettings.key_type === 'PHONE' ? pixSettings.key.replace('+55', '') : pixSettings.key;
              const content = `*${pixSettings.merchant_name}*\nChave PIX: ${pixKey} (${pixKeyType})`;

              const send = await this.createMessage(
                instance,
                getConversation,
                content,
                messageType,
                false,
                [],
                body,
                'WAID:' + body.key.id,
                quotedMsg,
              );
              if (!send) this.logger.warn('message not sent');
            } else {
              this.logger.warn('Interactive Button Message not mapped');
            }
          }
          return;
        }

        const isAdsMessage = adsMessage?.title || adsMessage?.body || adsMessage?.thumbnailUrl;
        if (isAdsMessage) {
          const imgBuffer = await axios.get(adsMessage.thumbnailUrl, { responseType: 'arraybuffer' });

          const contentType = imgBuffer.headers['content-type'];
          if (typeof contentType !== 'string') throw new Error('Media response is missing a valid Content-Type.');
          const extension = mimeTypes.extension(contentType);
          const mimeType = extension && mimeTypes.lookup(extension);

          if (!mimeType) {
            this.logger.warn('mimetype of Ads message not found');
            return;
          }

          const random = Math.random().toString(36).substring(7);
          const nameFile = `${random}.${mimeTypes.extension(mimeType)}`;
          const fileData = Buffer.from(imgBuffer.data, 'binary');

          const img = await Jimp.read(fileData);
          await img.cover({
            w: 320,
            h: 180,
          });
          const processedBuffer = await img.getBuffer(JimpMime.png);

          const fileStream = new Readable();
          fileStream._read = () => {}; // _read is required but you can noop it
          fileStream.push(processedBuffer);
          fileStream.push(null);

          const truncStr = (str: string, len: number) => {
            if (!str) return '';

            return str.length > len ? str.substring(0, len) + '...' : str;
          };

          const title = truncStr(adsMessage.title, 40);
          const description = truncStr(adsMessage?.body, 75);

          const send = await this.sendData(
            getConversation,
            fileStream,
            nameFile,
            messageType,
            `${bodyMessage}\n\n\n**${title}**\n${description}\n${adsMessage.sourceUrl}`,
            instance,
            body,
            'WAID:' + body.key.id,
          );

          if (!send) {
            this.logger.warn('message not sent');
            return;
          }

          return send;
        }

        if (body.key.remoteJid.includes('@g.us')) {
          const content = groupContent(body.key, body.pushName, bodyMessage);
          const send = await this.createMessage(
            instance,
            getConversation,
            content,
            messageType,
            false,
            [],
            body,
            'WAID:' + body.key.id,
            quotedMsg,
          );

          if (!send) {
            this.logger.warn('message not sent');
            return;
          }

          return send;
        } else {
          const send = await this.createMessage(
            instance,
            getConversation,
            bodyMessage,
            messageType,
            false,
            [],
            body,
            'WAID:' + body.key.id,
            quotedMsg,
          );

          if (!send) {
            this.logger.warn('message not sent');
            return;
          }

          return send;
        }
      }

      if (event === Events.MESSAGES_DELETE) {
        const chatwootDelete = this.configService.get<Chatwoot>('CHATWOOT').MESSAGE_DELETE;

        if (chatwootDelete === true) {
          if (!body?.key?.id) {
            this.logger.warn('message id not found');
            return;
          }

          const message = await this.getMessageByKeyId(instance, body.key.id);

          if (message?.chatwootMessageId && message?.chatwootConversationId) {
            await this.prismaRepository.message.deleteMany({
              where: {
                key: {
                  path: ['id'],
                  equals: body.key.id,
                },
                instanceId: instance.instanceId,
              },
            });

            return await client.messages.delete({
              accountId: this.provider.accountId,
              conversationId: message.chatwootConversationId,
              messageId: message.chatwootMessageId,
            });
          }
        }
      }

      if (event === 'messages.edit' || event === 'send.message.update') {
        const editedMessageContentRaw =
          body?.editedMessage?.conversation ??
          body?.editedMessage?.extendedTextMessage?.text ??
          body?.editedMessage?.imageMessage?.caption ??
          body?.editedMessage?.videoMessage?.caption ??
          body?.editedMessage?.documentMessage?.caption ??
          (typeof body?.text === 'string' ? body.text : undefined);

        const editedMessageContent = (editedMessageContentRaw ?? '').trim();

        if (!editedMessageContent) {
          this.logger.info('[CW.EDIT] Conteúdo vazio — ignorando (DELETE tratará se for revoke).');
          return;
        }

        const message = await this.getMessageByKeyId(instance, body?.key?.id);

        if (!message) {
          this.logger.warn('Message not found for edit event');
          return;
        }

        const key = message.key as WAMessageKey;

        const messageType = key?.fromMe ? 'outgoing' : 'incoming';

        if (message && message.chatwootConversationId && message.chatwootMessageId) {
          // Criar nova mensagem com formato: "Mensagem editada:\n\nteste1"
          const editedText = `\n\n\`${i18next.t('cw.message.edited')}:\`\n\n${editedMessageContent}`;

          const send = await this.createMessage(
            instance,
            message.chatwootConversationId,
            editedText,
            messageType,
            false,
            [],
            {
              key,
              message: { extendedTextMessage: { contextInfo: { stanzaId: key.id } } },
            },
            'WAID:' + (body.editEventId ?? body.key.id),
            body.editEventId ? message : null,
          );
          if (!send) {
            this.logger.warn('edited message not sent');
            return;
          }
        }
        return;
      }

      if (event === 'status.instance') {
        const data = body;
        const inbox = await this.getInbox(instance);

        if (!inbox) {
          this.logger.warn('inbox not found');
          return;
        }

        const msgStatus = i18next.t('cw.inbox.status', {
          inboxName: inbox.name,
          state: data.status,
        });

        await this.createBotMessage(instance, msgStatus, 'incoming');
      }

      if (event === 'connection.update' && body.status === 'open') {
        const waInstance = this.waMonitor.waInstances[instance.instanceName];
        if (!waInstance) return;

        const now = Date.now();
        const timeSinceLastNotification = now - (waInstance.lastConnectionNotification || 0);

        // Se a conexão foi estabelecida via QR code, notifica imediatamente.
        if (waInstance.qrCode && waInstance.qrCode.count > 0) {
          const msgConnection = i18next.t('cw.inbox.connected');
          await this.createBotMessage(instance, msgConnection, 'incoming');
          waInstance.qrCode.count = 0;
          waInstance.lastConnectionNotification = now;
          chatwootImport.clearAll(instance);
        }
        // Se não foi via QR code, verifica o throttling.
        else if (timeSinceLastNotification >= 30000) {
          const msgConnection = i18next.t('cw.inbox.connected');
          await this.createBotMessage(instance, msgConnection, 'incoming');
          waInstance.lastConnectionNotification = now;
        } else {
          this.logger.warn(
            `Connection notification skipped for ${instance.instanceName} - too frequent (${timeSinceLastNotification}ms since last)`,
          );
        }
      }

      if (event === 'qrcode.updated') {
        if (body.statusCode === 500) {
          const erroQRcode = `🚨 ${i18next.t('qrlimitreached')}`;
          return await this.createBotMessage(instance, erroQRcode, 'incoming');
        } else {
          const fileData = Buffer.from(body?.qrcode.base64.replace('data:image/png;base64,', ''), 'base64');

          const fileStream = new Readable();
          fileStream._read = () => {};
          fileStream.push(fileData);
          fileStream.push(null);

          await this.createBotQr(
            instance,
            i18next.t('qrgeneratedsuccesfully'),
            'incoming',
            fileStream,
            `${instance.instanceName}.png`,
          );

          let msgQrCode = `⚡️${i18next.t('qrgeneratedsuccesfully')}\n\n${i18next.t('scanqr')}`;

          if (body?.qrcode?.pairingCode) {
            msgQrCode =
              msgQrCode +
              `\n\n*Pairing Code:* ${body.qrcode.pairingCode.substring(0, 4)}-${body.qrcode.pairingCode.substring(
                4,
                8,
              )}`;
          }

          await this.createBotMessage(instance, msgQrCode, 'incoming');
        }
      }
    } catch (error) {
      this.logger.error(error);
    }
  }

  public normalizeJidIdentifier(remoteJid: string) {
    if (!remoteJid) {
      return '';
    }
    if (remoteJid.includes('@lid')) {
      return remoteJid;
    }
    return remoteJid.replace(/:\d+/, '').split('@')[0];
  }

  public isImportHistoryAvailable() {
    const uri = this.configService.get<Chatwoot>('CHATWOOT').IMPORT.DATABASE.CONNECTION.URI;

    return uri && uri !== 'postgres://user:password@hostname:port/dbname';
  }

  public async addHistoryMessages(
    instance: InstanceDto,
    messagesRaw: MessageModel[],
    historyContacts: Pick<ContactModel, 'remoteJid' | 'pushName'>[] = [],
  ) {
    if (!this.isImportHistoryAvailable()) {
      return;
    }

    const contacts = await this.prismaRepository.contact.findMany({
      where: { Instance: { name: instance.instanceName } },
      select: { remoteJid: true, pushName: true },
    });
    const waInstance = this.waMonitor.waInstances[instance.instanceName];
    const prepared = await prepareHistoryContacts(messagesRaw, [...contacts, ...historyContacts], (lid) =>
      waInstance.client.signalRepository.lidMapping.getPNForLID(lid),
    );
    if (prepared.length < messagesRaw.length) {
      this.logger.warn(
        `History retained in Evolution without a verified phone: ${messagesRaw.length - prepared.length}`,
      );
    }
    chatwootImport.addHistoryMessages(instance, prepared);
    return messagesRaw.length - prepared.length;
  }

  public addHistoryContacts(instance: InstanceDto, contactsRaw: ContactModel[]) {
    if (!this.isImportHistoryAvailable()) {
      return;
    }

    return chatwootImport.addHistoryContacts(instance, contactsRaw);
  }

  public async notifyHistoryImport(instance: InstanceDto, status: HistoryImportStatus) {
    if (!this.isImportHistoryAvailable()) return;

    let content: string;
    switch (status.stage) {
      case 'received':
        content = i18next.t('cw.import.batchReceived', {
          ...status,
          progress: status.progress === undefined ? i18next.t('cw.import.progressUnknown') : `${status.progress}%`,
        });
        break;
      case 'saved':
        content = i18next.t('cw.import.batchSaved', {
          ...status,
          progress: status.progress === undefined ? i18next.t('cw.import.progressUnknown') : `${status.progress}%`,
        });
        break;
      case 'failed':
        content = i18next.t('cw.import.batchFailed');
        break;
    }

    try {
      await this.createBotMessage(instance, content, 'incoming');
    } catch {
      this.logger.warn('Unable to publish history import status to the connection conversation.');
    }
  }

  public async importHistoryMessages(instance: InstanceDto, reportStatus = true) {
    if (!this.isImportHistoryAvailable()) {
      return;
    }

    if (reportStatus) await this.createBotMessage(instance, i18next.t('cw.import.importingMessages'), 'incoming');

    const totalMessagesImported = await chatwootImport.importHistoryMessages(
      instance,
      this,
      await this.getInbox(instance),
      this.provider,
    );
    if (this.provider.importContacts) await this.updateContactAvatarInRecentConversations(instance);

    const msg = Number.isInteger(totalMessagesImported)
      ? i18next.t('cw.import.messagesImported', { totalMessagesImported })
      : i18next.t('cw.import.messagesException');

    if (reportStatus) await this.createBotMessage(instance, msg, 'incoming');

    return totalMessagesImported;
  }

  public async updateContactAvatarInRecentConversations(instance: InstanceDto, limitContacts = 100) {
    try {
      if (!this.isImportHistoryAvailable()) {
        return;
      }

      const client = await this.clientCw(instance);
      if (!client) {
        this.logger.warn('client not found');
        return null;
      }

      const inbox = await this.getInbox(instance);
      if (!inbox) {
        this.logger.warn('inbox not found');
        return null;
      }

      const recentContacts = await chatwootImport.getContactsOrderByRecentConversations(
        inbox,
        this.provider,
        limitContacts,
      );

      const contactIdentifiers = recentContacts
        .map((contact) => contact.identifier)
        .filter((identifier) => identifier !== null);

      const contactsWithProfilePicture = (
        await this.prismaRepository.contact.findMany({
          where: {
            instanceId: instance.instanceId,
            id: {
              in: contactIdentifiers,
            },
            profilePicUrl: {
              not: null,
            },
          },
        })
      ).reduce((acc: Map<string, ContactModel>, contact: ContactModel) => acc.set(contact.id, contact), new Map());

      for (const contact of recentContacts) {
        if (contactsWithProfilePicture.has(contact.identifier)) {
          await client.contacts.update({
            accountId: this.provider.accountId,
            id: contact.id,
            data: {
              avatar_url: contactsWithProfilePicture.get(contact.identifier).profilePictureUrl || null,
            },
          });
        }
      }
    } catch (error) {
      this.logger.error(`Error on update avatar in recent conversations: ${error.toString()}`);
    }
  }

  private readonly replayingInstances = new Set<string>();
  private readonly deferredDocuments = new Map<string, number>();

  private deferStaleDocument(recordId: string, instanceName: string) {
    const retryAt = Date.now() + 30 * 60_000;
    this.deferredDocuments.set(recordId, retryAt);
    this.logger.warn({ event: 'chatwoot.document.deferred', instanceName, recordId, retryAt });
  }

  public deliveryTarget(provider: Pick<ChatwootDto, 'url' | 'accountId' | 'nameInbox'>): string {
    return createHash('sha256')
      .update(JSON.stringify([provider.url, provider.accountId, provider.nameInbox]))
      .digest('hex');
  }

  public async replayPendingMessages(instance: InstanceDto): Promise<void> {
    if (this.replayingInstances.has(instance.instanceName)) return;
    this.replayingInstances.add(instance.instanceName);
    for (const [id, until] of this.deferredDocuments) {
      if (until <= Date.now()) this.deferredDocuments.delete(id);
    }
    try {
      // The existing import connection provides account/inbox-scoped source-id deduplication.
      if (!this.isImportHistoryAvailable() || !this.configService.get<Chatwoot>('CHATWOOT').ENABLED) return;
      const provider = await this.waMonitor.waInstances[instance.instanceName]?.findChatwoot();
      if (!provider?.enabled) return;
      // Provider state is mutable on ChatwootService; keep each replay isolated from other instances.
      const delivery = new ChatwootService(this.waMonitor, this.configService, this.prismaRepository, this.cache);
      const inbox = await delivery.getInbox(instance);
      if (!inbox) return;
      let cursor: string | undefined;
      for (;;) {
        const messages = await this.prismaRepository.message.findMany({
          where: {
            Instance: { name: instance.instanceName },
            chatwootDeliveryPending: true,
            chatwootDeliveryTarget: this.deliveryTarget(provider),
            ...(cursor ? { id: { gt: cursor } } : {}),
          },
          orderBy: { id: 'asc' },
          take: 100,
        });
        if (!messages.length) break;
        for (const message of messages) {
          cursor = message.id;
          try {
            const key = message.key;
            if (!key || typeof key !== 'object' || Array.isArray(key) || typeof key.id !== 'string') continue;
            if (
              (isButtonType(message.messageType) || ['templateMessage', 'pollCreationMessage', 'pollCreationMessageV2', 'pollCreationMessageV3',
                'pollUpdateMessage'].includes(message.messageType)) &&
              (key.fromMe || !allowRichMessage(message.messageTimestamp, message.messageType))
            ) {
              continue;
            }
            if (isReactionRemoval(message.message)) {
              await this.prismaRepository.message.update({
                where: { id: message.id },
                data: { chatwootDeliveryPending: false },
              });
              this.logger.info({
                event: 'chatwoot.delivery.ignored',
                reason: 'reaction_removal',
                instanceName: instance.instanceName,
                recordId: message.id,
              });
              continue;
            }
            const existing = await this.pgClient.query(
              `SELECT m.id, m.inbox_id, c.display_id AS conversation_id FROM messages m
               JOIN conversations c ON c.id = m.conversation_id AND c.account_id = m.account_id
               WHERE m.account_id = $1 AND m.inbox_id = $2 AND m.source_id = $3 LIMIT 1`,
              [provider.accountId, inbox.id, 'WAID:' + key.id],
            );
            // Always reconcile a late import, even during a cooldown. Never clear a failed document.
            const staleDocument =
              message.messageType === 'documentMessage' && message.messageTimestamp < Date.now() / 1000 - 86400;
            if (!existing.rows[0] && staleDocument && this.deferredDocuments.has(message.id)) continue;
            const delivered =
              existing.rows[0] ||
              (await delivery.eventWhatsapp(
                Events.MESSAGES_UPSERT,
                instance,
                message,
                staleDocument ? () => this.deferStaleDocument(message.id, instance.instanceName) : undefined,
              ));
            if (delivered?.id) {
              await this.prismaRepository.message.update({
                where: { id: message.id },
                data: {
                  chatwootDeliveryPending: false,
                  chatwootMessageId: delivered.id,
                  chatwootInboxId: delivered.inbox_id,
                  chatwootConversationId: delivered.conversation_id,
                },
              });
            }
          } catch {
            this.logger.error({
              event: 'chatwoot.delivery.failed',
              instanceName: instance.instanceName,
              recordId: message.id,
            });
          }
        }
      }
      const pending = await this.prismaRepository.message.count({
        where: { Instance: { name: instance.instanceName }, chatwootDeliveryPending: true },
      });
      if (pending)
        this.logger.warn({ event: 'chatwoot.delivery.pending', instanceName: instance.instanceName, count: pending });
    } catch {
      this.logger.error({ event: 'chatwoot.delivery.replay.failed', instanceName: instance.instanceName });
    } finally {
      this.replayingInstances.delete(instance.instanceName);
    }
  }

  public async syncLostMessages(
    instance: InstanceDto,
    chatwootConfig: ChatwootDto,
    prepareMessage: (message: any) => any,
  ) {
    try {
      if (!this.isImportHistoryAvailable()) {
        return;
      }
      if (!this.configService.get<Database>('DATABASE').SAVE_DATA.MESSAGE_UPDATE) {
        return;
      }

      const inbox = await this.getInbox(instance);

      const sqlMessages = `select * from messages m
      where account_id = ${chatwootConfig.accountId}
      and inbox_id = ${inbox.id}
      and created_at >= now() - interval '6h'
      order by created_at desc`;

      const messagesData = (await this.pgClient.query(sqlMessages))?.rows;
      const ids: string[] = messagesData
        .filter((message) => !!message.source_id)
        .map((message) => message.source_id.replace('WAID:', ''));

      const savedMessages = await this.prismaRepository.message.findMany({
        where: {
          Instance: { name: instance.instanceName },
          messageTimestamp: { gte: Number(dayjs().subtract(6, 'hours').unix()) },
          chatwootDeliveryPending: false,
          AND: ids.map((id) => ({ key: { path: ['id'], not: id } })),
        },
      });

      const filteredMessages = savedMessages.filter(
        (msg: any) => !chatwootImport.isIgnorePhoneNumber(msg.key?.remoteJid),
      );
      const messagesRaw: any[] = [];
      for (const m of filteredMessages) {
        if (!m.message || !m.key || !m.messageTimestamp) {
          continue;
        }

        if (Long.isLong(m?.messageTimestamp)) {
          m.messageTimestamp = m.messageTimestamp?.toNumber();
        }

        messagesRaw.push(prepareMessage(m as any));
      }

      await this.addHistoryMessages(
        instance,
        messagesRaw.filter((msg) => !chatwootImport.isIgnorePhoneNumber(msg.key?.remoteJid)),
      );

      await chatwootImport.importHistoryMessages(instance, this, inbox, this.provider, false);
      const waInstance = this.waMonitor.waInstances[instance.instanceName];
      waInstance.clearCacheChatwoot();
    } catch {
      this.logger.error({ event: 'chatwoot.history.reconciliation.failed', instanceName: instance.instanceName });
    }
  }
}
