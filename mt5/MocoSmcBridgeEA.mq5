//+------------------------------------------------------------------+
//| MocoSmcBridgeEA.mq5                                              |
//| OpenTick SMC (PAXGUSDT) signal.json -> MT5 GOLD demo execution   |
//|                                                                  |
//| Safety defaults: demo accounts only, 0.01 lot, max 1 position,   |
//| signal freshness + PAXG/XM price-deviation checks, JST trading   |
//| windows 12:00-14:00 / 17:00-20:00. SL/TP are shifted by the      |
//| PAXG-vs-XM price offset so the risk distance stays as signalled. |
//| v1.01: profit trailing - once unrealized profit reaches 1R, the  |
//| stop follows at peak profit minus 40% retrace (backtest: this    |
//| exit cut losses by ~10R over 180d vs fixed SL/TP).               |
//+------------------------------------------------------------------+
#property copyright "Moco"
#property version   "1.01"
#property strict

#include <Trade/Trade.mqh>

input string InpSignalFile        = "signal.json"; // in MT5 Common\\Files
input double InpLot               = 0.01;
input long   InpMagic             = 20261224;
input bool   InpDemoOnly          = true;          // refuse real accounts
input int    InpMaxSignalAgeMin   = 45;            // trigger bar age limit
input int    InpMaxFileAgeMin     = 10;            // bridge heartbeat limit
input double InpMaxDeviationUSD   = 15.0;          // |XM price - PAXG entry| limit
input bool   InpUseJstWindows     = true;          // 12-14 / 17-20 JST only
input int    InpSlippagePoints    = 50;
input bool   InpUseTrailing       = true;          // trail stop after InpTrailStartR
input double InpTrailStartR       = 1.0;           // start trailing at this profit (R)
input double InpTrailRetracePct   = 40.0;          // exit level = peak profit * (1 - this%)

CTrade trade;
string g_lastSeenId = "";

//--- tiny JSON field readers (the bridge writes a known, flat shape) ---
int JsonValuePos(const string text, const string key, const int from)
  {
   string pat = "\"" + key + "\"";
   int p = StringFind(text, pat, from);
   if(p < 0) return -1;
   int colon = StringFind(text, ":", p + StringLen(pat));
   if(colon < 0) return -1;
   int i = colon + 1;
   while(i < StringLen(text) && (StringGetCharacter(text, i) == ' ' ||
         StringGetCharacter(text, i) == '\t' || StringGetCharacter(text, i) == '\n' ||
         StringGetCharacter(text, i) == '\r'))
      i++;
   return i;
  }

string JsonString(const string text, const string key, const int from)
  {
   int i = JsonValuePos(text, key, from);
   if(i < 0 || StringGetCharacter(text, i) != '"') return "";
   int j = StringFind(text, "\"", i + 1);
   if(j < 0) return "";
   return StringSubstr(text, i + 1, j - i - 1);
  }

double JsonNumber(const string text, const string key, const int from, bool &ok)
  {
   int i = JsonValuePos(text, key, from);
   ok = (i >= 0);
   if(!ok) return 0.0;
   int j = i;
   while(j < StringLen(text))
     {
      ushort ch = StringGetCharacter(text, j);
      if((ch >= '0' && ch <= '9') || ch == '.' || ch == '-' || ch == '+' || ch == 'e' || ch == 'E')
         j++;
      else
         break;
     }
   if(j == i) { ok = false; return 0.0; }
   return StringToDouble(StringSubstr(text, i, j - i));
  }

bool InJstWindow()
  {
   if(!InpUseJstWindows) return true;
   MqlDateTime dt;
   TimeToStruct(TimeGMT() + 9 * 3600, dt); // JST
   if(dt.day_of_week == 0 || dt.day_of_week == 6) return false;
   int mins = dt.hour * 60 + dt.min;
   return (mins >= 12 * 60 && mins < 14 * 60) || (mins >= 17 * 60 && mins < 20 * 60);
  }

int CountMyPositions()
  {
   int n = 0;
   for(int i = PositionsTotal() - 1; i >= 0; i--)
     {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0) continue;
      if(PositionGetString(POSITION_SYMBOL) == _Symbol &&
         PositionGetInteger(POSITION_MAGIC) == InpMagic)
         n++;
     }
   return n;
  }

string ReadSignalFile()
  {
   int h = FileOpen(InpSignalFile, FILE_READ | FILE_TXT | FILE_ANSI | FILE_COMMON);
   if(h == INVALID_HANDLE) return "";
   string text = "";
   while(!FileIsEnding(h))
      text += FileReadString(h) + "\n";
   FileClose(h);
   return text;
  }


//--- profit trailing -------------------------------------------------
// Initial risk and peak price are kept in GlobalVariables per ticket so an
// EA restart does not lose them. R = initial entry-to-SL distance.
void ManageTrailing()
  {
   if(!InpUseTrailing) return;
   MqlTick tick;
   if(!SymbolInfoTick(_Symbol, tick)) return;
   int digits = (int)SymbolInfoInteger(_Symbol, SYMBOL_DIGITS);
   double point = SymbolInfoDouble(_Symbol, SYMBOL_POINT);
   long stopsLevel = SymbolInfoInteger(_Symbol, SYMBOL_TRADE_STOPS_LEVEL);
   for(int i = PositionsTotal() - 1; i >= 0; i--)
     {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0) continue;
      if(PositionGetString(POSITION_SYMBOL) != _Symbol ||
         PositionGetInteger(POSITION_MAGIC) != InpMagic)
         continue;
      long type = PositionGetInteger(POSITION_TYPE);
      double entry = PositionGetDouble(POSITION_PRICE_OPEN);
      double sl = PositionGetDouble(POSITION_SL);
      double tp = PositionGetDouble(POSITION_TP);
      double dir = (type == POSITION_TYPE_BUY) ? 1.0 : -1.0;
      double exitPrice = (type == POSITION_TYPE_BUY) ? tick.bid : tick.ask;

      string riskKey = "MSB_" + IntegerToString((long)ticket) + "_risk";
      string peakKey = "MSB_" + IntegerToString((long)ticket) + "_peak";
      double risk = GlobalVariableCheck(riskKey) ? GlobalVariableGet(riskKey) : 0.0;
      if(risk <= 0.0)
        {
         if(sl <= 0.0) continue; // no initial stop to measure R from
         risk = MathAbs(entry - sl);
         if(risk <= 0.0) continue;
         GlobalVariableSet(riskKey, risk);
        }
      double peak = GlobalVariableCheck(peakKey) ? GlobalVariableGet(peakKey) : entry;
      peak = (dir > 0) ? MathMax(peak, exitPrice) : MathMin(peak, exitPrice);
      GlobalVariableSet(peakKey, peak);

      double peakR = dir * (peak - entry) / risk;
      if(peakR < InpTrailStartR) continue;
      double trailR = peakR * (1.0 - InpTrailRetracePct / 100.0);
      double newSl = NormalizeDouble(entry + dir * trailR * risk, digits);
      // Only ever move the stop in the favourable direction, in small steps.
      if(dir > 0 && newSl <= sl + 5 * point) continue;
      if(dir < 0 && sl > 0.0 && newSl >= sl - 5 * point) continue;
      // Respect the broker stops level.
      if(dir > 0 && tick.bid - newSl < stopsLevel * point) continue;
      if(dir < 0 && newSl - tick.ask < stopsLevel * point) continue;
      trade.SetExpertMagicNumber(InpMagic);
      if(trade.PositionModify(ticket, newSl, tp))
         PrintFormat("MocoSmcBridgeEA: trailing SL ticket %I64u -> %.2f (peak %.2fR)",
                     ticket, newSl, peakR);
      else
         PrintFormat("MocoSmcBridgeEA: trailing modify failed ticket %I64u retcode=%d %s",
                     ticket, trade.ResultRetcode(), trade.ResultRetcodeDescription());
     }
  }

void CheckSignal()
  {
   if(InpDemoOnly && AccountInfoInteger(ACCOUNT_TRADE_MODE) != ACCOUNT_TRADE_MODE_DEMO)
     {
      static bool warned = false;
      if(!warned) { Print("MocoSmcBridgeEA: demo-only guard ON, real account -> no trading."); warned = true; }
      return;
     }
   string text = ReadSignalFile();
   if(text == "") return; // bridge not running yet

   bool okGen = false;
   double generatedAt = JsonNumber(text, "generatedAt", 0, okGen);
   long nowGmt = (long)TimeGMT();
   if(!okGen || nowGmt - (long)generatedAt > InpMaxFileAgeMin * 60)
      return; // stale bridge heartbeat

   int sigPos = JsonValuePos(text, "signal", 0);
   if(sigPos < 0) return;
   if(StringSubstr(text, sigPos, 4) == "null") return; // no signal

   string id   = JsonString(text, "id", sigPos);
   string side = JsonString(text, "side", sigPos);
   bool okT = false, okE = false, okSl = false, okTp = false;
   double sigTime = JsonNumber(text, "time", sigPos, okT);
   double entry   = JsonNumber(text, "entry", sigPos, okE);
   double sl      = JsonNumber(text, "sl", sigPos, okSl);
   double tp      = JsonNumber(text, "tp", sigPos, okTp);
   if(id == "" || (side != "LONG" && side != "SHORT") || !okT || !okE || !okSl || !okTp)
      return;
   if(id == g_lastSeenId) return; // already handled this signal

   if(nowGmt - (long)sigTime > InpMaxSignalAgeMin * 60)
     {
      Print("MocoSmcBridgeEA: signal ", id, " too old, skipped.");
      g_lastSeenId = id;
      return;
     }
   if(!InJstWindow()) return; // keep unseen: may still be fresh when window opens
   if(CountMyPositions() >= 1) return;

   MqlTick tick;
   if(!SymbolInfoTick(_Symbol, tick)) return;
   double refPrice = (side == "LONG") ? tick.ask : tick.bid;
   double offset = refPrice - entry; // PAXG -> XM GOLD shift
   if(MathAbs(offset) > InpMaxDeviationUSD)
     {
      PrintFormat("MocoSmcBridgeEA: deviation %.2f USD over limit %.2f, signal %s skipped.",
                  offset, InpMaxDeviationUSD, id);
      g_lastSeenId = id;
      return;
     }

   int digits = (int)SymbolInfoInteger(_Symbol, SYMBOL_DIGITS);
   double adjSl = NormalizeDouble(sl + offset, digits);
   double adjTp = NormalizeDouble(tp + offset, digits);
   double lot = MathMax(SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MIN),
                MathMin(InpLot, SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MAX)));

   trade.SetExpertMagicNumber(InpMagic);
   trade.SetDeviationInPoints(InpSlippagePoints);
   bool sent = (side == "LONG")
      ? trade.Buy(lot, _Symbol, 0.0, adjSl, adjTp, "OpenTickSMC " + id)
      : trade.Sell(lot, _Symbol, 0.0, adjSl, adjTp, "OpenTickSMC " + id);
   if(sent && trade.ResultRetcode() == TRADE_RETCODE_DONE)
     {
      PrintFormat("MocoSmcBridgeEA: %s %.2f lot @ %.2f SL %.2f TP %.2f (offset %.2f, %s)",
                  side, lot, refPrice, adjSl, adjTp, offset, id);
      g_lastSeenId = id;
     }
   else
      PrintFormat("MocoSmcBridgeEA: order failed retcode=%d %s", trade.ResultRetcode(), trade.ResultRetcodeDescription());
  }

int OnInit()
  {
   EventSetTimer(5);
   Print("MocoSmcBridgeEA started. Reading Common\\Files\\", InpSignalFile,
         " demoOnly=", InpDemoOnly, " lot=", InpLot);
   CheckSignal();
   return INIT_SUCCEEDED;
  }

void OnDeinit(const int reason) { EventKillTimer(); }
void OnTimer() { CheckSignal(); ManageTrailing(); }
void OnTick()  { ManageTrailing(); }
