/** Shared pagination and request lifecycle for both association leaderboards. */
const { describeSearch } = require('./rank-view.js');

const boardSearchMethods = {
  async applyKeyword(keyword, delay = 0) {
    const request = this.boardRequest = (this.boardRequest || 0) + 1;
    const view = this.view || {};
    const idle = describeSearch([], keyword);
    this.setData({
      keyword: idle.keyword, searching: idle.searching, searchLoading: false,
      searchError: '', searchCursor: '', rows: idle.searching ? [] : (view.rows || []),
      empty: !idle.searching && Boolean(view.empty), emptyNote: view.emptyNote || '',
      playerCountText: idle.searching ? '' : (view.playerCountText || ''),
    });
    if (!idle.searching || !this.boardClient) return;
    this.setData({ searchLoading: true });
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    if (request === this.boardRequest) return this.loadBoardSearchPage(request, '');
  },

  async loadBoardSearchPage(request, cursor) {
    const keyword = this.data.keyword;
    try {
      const page = await this.fetchBoardPage(this.boardClient, { keyword, cursor });
      if (request !== this.boardRequest) return;
      if (page.resetRequired) {
        this.setData({ rows: [], searchLoading: false, searchError: page.message || '榜单已变化，请重新搜索',
          searchCursor: '', empty: false, playerCountText: '' });
        return;
      }
      if (!page.ok) throw new Error(page.message || '搜索失败');
      const merged = cursor ? [...this.data.rows, ...page.rows] : page.rows;
      const rows = [...new Map(merged.map(row => [row.userId, row])).values()];
      this.setData({
        rows, searchLoading: false, searchError: '', searchCursor: page.nextCursor || '',
        empty: rows.length === 0, emptyNote: describeSearch([], keyword).emptyNote,
        playerCountText: `找到 ${page.total} 人`,
      });
    } catch (error) {
      if (request !== this.boardRequest) return;
      this.setData({ searchLoading: false, searchError: error.message || '搜索失败' });
    }
  },

  onInputKeyword(event) {
    return this.applyKeyword(event.detail.value, 300);
  },

  onClearKeyword() {
    return this.applyKeyword('');
  },

  onMoreBoardSearch() {
    if (this.data.searchLoading || !this.data.searching || !this.boardClient) return;
    this.setData({ searchLoading: true, searchError: '' });
    return this.loadBoardSearchPage(this.boardRequest, this.data.searchCursor || '');
  },
};

module.exports = { boardSearchMethods };
