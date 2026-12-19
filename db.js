/**
 * IndexedDB хранилище для AILimit
 * Глобальные ключи, профили проектов, ветки чатов и снапшоты
 */

class AILimitDB {
    constructor() {
        this.dbName = 'AILimitDB';
        this.version = 1;
        this.db = null;
        this.init();
    }

    async init() {
        return new Promise((resolve, reject) => {
            const request = indexedDB.open(this.dbName, this.version);

            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
                this.db = request.result;
                resolve(this.db);
            };

            request.onupgradeneeded = (event) => {
                const db = event.target.result;
                
                // Глобальные настройки (один ключ - много значений)
                if (!db.objectStoreNames.contains('globals')) {
                    const globalStore = db.createObjectStore('globals', { keyPath: 'key' });
                    globalStore.createIndex('key', 'key', { unique: true });
                }

                // Профили проектов
                if (!db.objectStoreNames.contains('projects')) {
                    const projectStore = db.createObjectStore('projects', { keyPath: 'id' });
                    projectStore.createIndex('name', 'name', { unique: false });
                    projectStore.createIndex('createdAt', 'createdAt', { unique: false });
                }

                // Ветки чатов внутри проектов
                if (!db.objectStoreNames.contains('chatBranches')) {
                    const branchStore = db.createObjectStore('chatBranches', { keyPath: 'id' });
                    branchStore.createIndex('projectId', 'projectId', { unique: false });
                    branchStore.createIndex('createdAt', 'createdAt', { unique: false });
                }

                // Сообщения чата
                if (!db.objectStoreNames.contains('messages')) {
                    const messageStore = db.createObjectStore('messages', { keyPath: 'id' });
                    messageStore.createIndex('branchId', 'branchId', { unique: false });
                    messageStore.createIndex('timestamp', 'timestamp', { unique: false });
                }

                // Снапшоты для отката
                if (!db.objectStoreNames.contains('snapshots')) {
                    const snapshotStore = db.createObjectStore('snapshots', { keyPath: 'id' });
                    snapshotStore.createIndex('projectId', 'projectId', { unique: false });
                    snapshotStore.createIndex('createdAt', 'createdAt', { unique: false });
                }
            };
        });
    }

    // Глобальные настройки
    async setGlobal(key, value) {
        const transaction = this.db.transaction(['globals'], 'readwrite');
        const store = transaction.objectStore('globals');
        await store.put({ key, value });
    }

    async getGlobal(key) {
        const transaction = this.db.transaction(['globals'], 'readonly');
        const store = transaction.objectStore('globals');
        const request = store.get(key);
        
        return new Promise((resolve, reject) => {
            request.onsuccess = () => resolve(request.result?.value);
            request.onerror = () => reject(request.error);
        });
    }

    // Проекты
    async createProject(name, description = '') {
        const transaction = this.db.transaction(['projects'], 'readwrite');
        const store = transaction.objectStore('projects');
        
        const project = {
            id: this.generateId(),
            name,
            description,
            createdAt: Date.now(),
            updatedAt: Date.now()
        };

        await store.add(project);
        return project;
    }

    async getProjects() {
        const transaction = this.db.transaction(['projects'], 'readonly');
        const store = transaction.objectStore('projects');
        const request = store.getAll();
        
        return new Promise((resolve, reject) => {
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
    }

    async deleteProject(projectId) {
        const transaction = this.db.transaction(['projects', 'chatBranches', 'messages', 'snapshots'], 'readwrite');
        
        // Удаляем проект
        const projectStore = transaction.objectStore('projects');
        await projectStore.delete(projectId);

        // Удаляем связанные ветки
        const branchStore = transaction.objectStore('chatBranches');
        const branchIndex = branchStore.index('projectId');
        const branches = await branchIndex.getAll(projectId);
        branches.forEach(branch => branchStore.delete(branch.id));

        // Удаляем связанные сообщения
        const messageStore = transaction.objectStore('messages');
        const messageIndex = messageStore.index('branchId');
        for (const branch of branches) {
            const messages = await messageIndex.getAll(branch.id);
            messages.forEach(msg => messageStore.delete(msg.id));
        }

        // Удаляем связанные снапшоты
        const snapshotStore = transaction.objectStore('snapshots');
        const snapshotIndex = snapshotStore.index('projectId');
        const snapshots = await snapshotIndex.getAll(projectId);
        snapshots.forEach(snapshot => snapshotStore.delete(snapshot.id));
    }

    // Ветки чатов
    async createChatBranch(projectId, name = 'Новая ветка') {
        const transaction = this.db.transaction(['chatBranches'], 'readwrite');
        const store = transaction.objectStore('chatBranches');
        
        const branch = {
            id: this.generateId(),
            projectId,
            name,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            isActive: true
        };

        await store.add(branch);
        return branch;
    }

    async getChatBranches(projectId) {
        const transaction = this.db.transaction(['chatBranches'], 'readonly');
        const store = transaction.objectStore('chatBranches');
        const index = store.index('projectId');
        const request = index.getAll(projectId);
        
        return new Promise((resolve, reject) => {
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
    }

    async switchChatBranch(branchId) {
        const transaction = this.db.transaction(['chatBranches'], 'readwrite');
        const store = transaction.objectStore('chatBranches');
        
        // Деактивируем все ветки
        const allBranches = await store.getAll();
        for (const branch of allBranches) {
            if (branch.isActive) {
                await store.put({ ...branch, isActive: false });
            }
        }

        // Активируем выбранную ветку
        const branch = await store.get(branchId);
        if (branch) {
            await store.put({ ...branch, isActive: true });
        }
    }

    // Сообщения
    async addMessage(branchId, role, content, metadata = {}) {
        const transaction = this.db.transaction(['messages'], 'readwrite');
        const store = transaction.objectStore('messages');
        
        const message = {
            id: this.generateId(),
            branchId,
            role,
            content,
            metadata,
            timestamp: Date.now()
        };

        await store.add(message);
        return message;
    }

    async getMessages(branchId) {
        const transaction = this.db.transaction(['messages'], 'readonly');
        const store = transaction.objectStore('messages');
        const index = store.index('branchId');
        const request = index.getAll(branchId);
        
        return new Promise((resolve, reject) => {
            request.onsuccess = () => resolve(request.result.sort((a, b) => a.timestamp - b.timestamp));
            request.onerror = () => reject(request.error);
        });
    }

    async clearChatBranch(branchId) {
        const transaction = this.db.transaction(['messages'], 'readwrite');
        const store = transaction.objectStore('messages');
        const index = store.index('branchId');
        const messages = await index.getAll(branchId);
        
        for (const message of messages) {
            await store.delete(message.id);
        }
    }

    // Снапшоты
    async createSnapshot(projectId, data, description = '') {
        const transaction = this.db.transaction(['snapshots'], 'readwrite');
        const store = transaction.objectStore('snapshots');
        
        const snapshot = {
            id: this.generateId(),
            projectId,
            data,
            description,
            createdAt: Date.now()
        };

        await store.add(snapshot);
        return snapshot;
    }

    async getSnapshots(projectId) {
        const transaction = this.db.transaction(['snapshots'], 'readonly');
        const store = transaction.objectStore('snapshots');
        const index = store.index('projectId');
        const request = index.getAll(projectId);
        
        return new Promise((resolve, reject) => {
            request.onsuccess = () => resolve(request.result.sort((a, b) => b.createdAt - a.createdAt));
            request.onerror = () => reject(request.error);
        });
    }

    async restoreSnapshot(snapshotId) {
        const transaction = this.db.transaction(['snapshots'], 'readonly');
        const store = transaction.objectStore('snapshots');
        const snapshot = await store.get(snapshotId);
        return snapshot?.data;
    }

    // Вспомогательные методы
    generateId() {
        return Date.now().toString(36) + Math.random().toString(36).substr(2);
    }

    async clearAllData() {
        const stores = ['globals', 'projects', 'chatBranches', 'messages', 'snapshots'];
        const transaction = this.db.transaction(stores, 'readwrite');
        
        for (const storeName of stores) {
            const store = transaction.objectStore(storeName);
            await store.clear();
        }
    }
}

// Экспорт синглтона
export const db = new AILimitDB();
